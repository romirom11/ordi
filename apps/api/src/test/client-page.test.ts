/**
 * The client's page (PRD §11.8; plan 2026-12-24-005, U6): what it may say and
 * to whom, what is shown on it, and the note for the client.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, and, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { ClientPortalView, ClientPage } from '@ordi/shared';
import { app, json, reqAs, resetDb, seedRolesAndUsers, setTestSmtp, userWith } from './helpers';
import { seedChartOfAccounts } from '../seed-baseline';
import { sha256 } from '../lib/crypto';
import { isPrivateTool } from '../domains/agents/private-tools';

// The built SPA, so the page itself is served and can be searched too.
vi.hoisted(() => {
  const { mkdtempSync, writeFileSync } = process.getBuiltinModule('node:fs');
  const dist = mkdtempSync(`${process.getBuiltinModule('node:os').tmpdir()}/ordi-client-page-`);
  writeFileSync(`${dist}/index.html`, '<!doctype html><div id="root"></div>');
  process.env.WEB_DIST = dist;
});
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async () => ({}), verify: async () => true }) } }));

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: ReturnType<typeof reqAs>;
let typeId: string;
const db = () => getDb().db;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

let visits = 0;
/** Whoever holds the link, each time from another address: lookups are limited per address. */
const visit = (path: string, headers: Record<string, string> = {}) =>
  app.request(`/api/v1${path}`, { headers: { 'x-forwarded-for': `10.0.${visits >> 8}.${visits++ & 255}`, ...headers } });

const newCompany = async (over: Record<string, unknown> = {}): Promise<string> =>
  (await json(owner.post('/companies', { name: 'Lumen Studio', status: 'active', ...over }))).id;
let keys = 0;
const newProject = async (companyId: string, over: Record<string, unknown> = {}): Promise<any> => {
  const n = keys++;
  const res = await owner.post('/projects', { name: 'Website', key: `P${String.fromCharCode(65 + (n % 26), 65 + Math.floor(n / 26))}`, projectTypeId: typeId, companyId, ...over });
  expect(res.status).toBe(201);
  return json(owner.get(`/projects/${(await json(res)).id}`));
};
const portal = (companyId: string): Promise<ClientPortalView> => json(owner.get(`/companies/${companyId}/portal`));
const set = async (companyId: string, change: Record<string, unknown>): Promise<ClientPortalView> => {
  const res = await owner.patch(`/companies/${companyId}/portal`, change);
  expect(res.status, await res.clone().text()).toBe(200);
  return json(res);
};
const ALL = ['decisions', 'invoices', 'status', 'milestones', 'hours', 'content'];
const page = async (p: { portalToken: string | null }): Promise<ClientPage> => {
  const res = await visit(`/portal/${p.portalToken}`);
  expect(res.status).toBe(200);
  return json(res);
};
const opens = async (p: { portalToken: string | null }) => (await visit(`/portal/${p.portalToken}`)).status;
const newInvoice = async (companyId: string, over: Record<string, unknown> = {}): Promise<any> => {
  const { id } = await json(owner.post('/invoices', { companyId, issueDate: day(-20), dueDate: day(10), currency: 'EUR', items: [{ description: 'Design', quantity: 1, unitPrice: 100 }], ...over }));
  await owner.post(`/invoices/${id}/mark-sent`);
  return json(owner.get(`/invoices/${id}`));
};
const newQuote = async (companyId: string, over: Record<string, unknown> = {}): Promise<any> => {
  const { id } = await json(owner.post('/quotes', { companyId, issueDate: day(-3), currency: 'EUR', items: [{ description: 'Website', quantity: 1, unitPrice: 11500 }], ...over }));
  await owner.post(`/quotes/${id}/mark-sent`);
  return json(owner.get(`/quotes/${id}`));
};
const newTask = async (projectId: string, title: string): Promise<string> => (await json(owner.post('/tasks', { projectId, title }))).id;
const log = async (projectId: string, taskId: string, hours: number, over: Record<string, unknown> = {}) => {
  await db().insert(schema.timeEntries).values({ taskId, projectId, userId: users.owner!.userId, startedAt: new Date(), durationSeconds: hours * 3600, ...over });
};
async function newPosts(projectId: string, name: string, n: number): Promise<{ id: string; brandId: string; items: string[] }> {
  const brand = await json(owner.post('/content/brands', { projectId, name, accounts: [{ networkId: 'cnet_x', handle: `@${name.toLowerCase()}` }] }));
  const items: string[] = [];
  for (let i = 0; i < n; i++) {
    const item = await json(owner.post('/content/items', { accountId: brand.accounts[0].id, topic: 'ZZTOPIC', publishAt: new Date(Date.now() + 86_400_000).toISOString(), parts: [{ body: `Post ${i}` }] }));
    expect((await owner.post(`/content/items/${item.id}/submit`, { version: item.version })).status).toBe(200);
    items.push(item.id);
  }
  return { id: brand.id, brandId: brand.id, items };
}
const reviewLink = (itemIds: string[]) => json(owner.post('/content/review-links', { itemIds, label: 'ZZLABEL' }));

/** An answer without its links' tokens: they are random letters, which may spell a planted word. */
const withoutTokens = (text: string) => text.replace(/\/(q|i|r)\/[\w-]+/g, '/$1/');

/** Every key of an answer as a path, whatever the values. */
function keysOf(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((v) => keysOf(v, `${at}[]`)))];
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => [`${at}.${k}`, ...keysOf(v, `${at}.${k}`)]);
  return [];
}

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(db());
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  typeId = (await json(owner.post('/project-types', { name: 'Client work', requiresClient: true }))).id;
});
beforeEach(async () => { await setTestSmtp(false); });
afterAll(async () => { await setTestSmtp(false); });

describe('what leaves with the page', () => {
  it('is exactly the fields listed here, and none of the words the team keeps to itself', async () => {
    const companyId = await newCompany({ domain: 'zzdomain.test', billingEmail: 'zzbilling@lumen.test' });
    const other = await newCompany({ name: 'ZZOTHERCLIENT' });
    const shown = await newProject(companyId, { name: 'Website', startDate: day(-30), targetDate: day(60), summary: 'ZZSUMMARY', description: 'ZZDESCRIPTION', leadId: users.owner!.userId });
    const hidden = await newProject(companyId, { name: 'ZZUNSHARED' });
    const secret = await newProject(companyId, { name: 'ZZPRIVATE', visibility: 'private' });
    const theirs = await newProject(other, { name: 'ZZTHEIRS' });
    await db().update(schema.users).set({ name: 'ZZCOLLEAGUE', email: 'zzcolleague@studio.test' }).where(eq(schema.users.id, users.owner!.userId));

    for (const p of [shown, hidden, secret, theirs]) {
      for (const [i, name] of ['Research', 'Design'].entries()) {
        await db().insert(schema.milestones).values({ projectId: p.id, name: p === shown ? name : `ZZSTAGE ${name}`, targetDate: day(20), done: !i, position: i });
      }
    }
    // Everywhere the team writes for itself.
    const taskId = await newTask(shown.id, 'ZZTASK');
    await db().update(schema.tasks).set({ description: { text: 'ZZTASKTEXT' }, customFields: { zz: 'ZZFIELD' } }).where(eq(schema.tasks.id, taskId));
    await owner.post(`/tasks/${taskId}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ZZCOMMENT' }] }] } });
    await db().insert(schema.projectUpdates).values({ projectId: shown.id, body: { text: 'ZZUPDATE' }, health: 'off_track' });
    await db().insert(schema.projectBudgets).values({ projectId: shown.id, amount: '98765.43', currency: 'EUR', hours: '765.25' });
    await db().insert(schema.projectRates).values({ projectId: shown.id, hourlyRate: '87.65', currency: 'EUR' });
    await log(shown.id, taskId, 5, { hourlyRate: '87.65', costRate: '43.21', costCurrency: 'EUR', rateCurrency: 'EUR', note: 'ZZWORKNOTE' });
    await log(shown.id, taskId, 3, { billable: false });
    await log(hidden.id, await newTask(hidden.id, 'ZZTASK'), 333);
    await db().insert(schema.expenses).values({ companyId, projectId: shown.id, amount: '654.32', currency: 'EUR', date: day(0), description: 'ZZEXPENSE' });
    await db().insert(schema.scopes).values({ id: 'zzscope', projectId: shown.id });
    await db().insert(schema.scopeLines).values({ id: 'zzline', scopeId: 'zzscope', kind: 'excluded', text: 'ZZSCOPELINE' });
    await db().insert(schema.clientRequests).values({ projectId: shown.id, source: 'manual', sourceId: ulid(), text: 'ZZREQUEST', requester: 'ZZREQUESTER', verdict: 'outside', lineText: 'ZZSCOPELINE', reason: 'ZZREASON' });
    await db().insert(schema.intakeItems).values({ projectId: shown.id, title: 'ZZINTAKE', requesterEmail: 'zzintake@lumen.test' });
    await db().update(schema.intakeSettings).set({ formToken: 'requestformtoken', formEnabled: true, mailbox: { host: 'zzmailbox' }, formConfig: { heading: 'ZZFORM' } }).where(eq(schema.intakeSettings.projectId, shown.id));
    await db().insert(schema.projectResources).values({ projectId: shown.id, kind: 'link', label: 'ZZRESOURCE', url: 'https://zzresource.test' });
    await db().insert(schema.contacts).values({ companyId, firstName: 'ZZCONTACT', email: 'zzcontact@lumen.test' });
    await db().insert(schema.notes).values({ companyId, body: { text: 'ZZNOTE' }, authorId: users.owner!.userId } as typeof schema.notes.$inferInsert);
    const stage = await json(owner.post('/deal-stages', { name: 'ZZDEALSTAGE' }));
    const deal = await json(owner.post('/deals', { companyId, title: 'ZZDEAL', amount: 5432.1, currency: 'EUR', stageId: stage.id }));

    const items = [{ description: 'ZZLINE', quantity: 1, unitPrice: 100 }];
    // Of the lines only the first one's first line names the quote.
    const lines = [{ description: 'Website and blog\nZZLINETEXT', quantity: 1, unitPrice: 100 }, { description: 'ZZLINE', quantity: 1, unitPrice: 0 }];
    const quote = await newQuote(companyId, { items: lines, validUntil: day(12), notes: 'ZZQUOTENOTE', terms: 'ZZTERMS', dealId: deal.id });
    await db().update(schema.quotes).set({ status: 'declined', declineComment: 'ZZDECLINE' }).where(eq(schema.quotes.id, (await newQuote(companyId)).id));
    await newInvoice(companyId, { items, projectId: hidden.id, notes: 'ZZINVOICENOTE' });
    const paid = await newInvoice(companyId);
    expect((await owner.post(`/invoices/${paid.id}/payments`, { amount: 100, date: day(0), method: 'bank', currency: 'EUR', notes: 'ZZPAYMENT' })).status).toBeLessThan(300);
    const draft = await json(owner.post('/invoices', { companyId, issueDate: day(0), items }));
    await db().update(schema.invoices).set({ number: 'ZZDRAFT' }).where(eq(schema.invoices.id, draft.id));
    const draftQuote = await json(owner.post('/quotes', { companyId, issueDate: day(0), items }));
    await db().update(schema.quotes).set({ number: 'ZZDRAFTQUOTE' }).where(eq(schema.quotes.id, draftQuote.id));
    await newInvoice(other, { items });
    const { items: posts } = await newPosts(shown.id, 'Lumen', 2);
    await reviewLink(posts);
    await newPosts(hidden.id, 'ZZBRAND', 1);

    const p = await set(companyId, { enabled: true, sections: ALL, projectIds: [shown.id], language: 'uk' });
    expect((await owner.put(`/projects/${shown.id}/client-note`, { note: 'The new photos look great.' })).status).toBe(200);

    const res = await visit(`/portal/${p.portalToken}`);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const text = await res.text();
    const answer = JSON.parse(text) as ClientPage;
    expect(keysOf(answer).sort()).toEqual([
      '.language', '.company', '.workspace', '.workspace.name', '.workspace.logo', '.questionsTo',
      '.decisions', ...['kind', 'number', 'about', 'project', 'total', 'currency', 'validUntil', 'validUntil.day', 'validUntil.past', 'link'].map((k) => `.decisions[].${k}`),
      '.posts', ...['brand', 'count', 'link'].map((k) => `.posts[].${k}`),
      '.toPay', ...['number', 'amount', 'currency', 'dueDate', 'overdue', 'link'].map((k) => `.toPay[].${k}`),
      '.documents', ...['kind', 'number', 'status', 'total', 'currency', 'date', 'dateOf', 'link'].map((k) => `.documents[].${k}`),
      '.projects', ...['name', 'status', 'stages', 'hours', 'requestLink'].map((k) => `.projects[].${k}`),
      ...['state', 'startsOn', 'stages', 'stages.done', 'stages.total', 'next', 'next.name', 'next.by', 'next.by.day', 'next.by.past',
        'finish', 'finish.day', 'finish.past', 'note', 'note.text', 'note.at'].map((k) => `.projects[].status.${k}`),
      ...['name', 'day', 'done'].map((k) => `.projects[].stages[].${k}`),
      ...['month', 'total'].map((k) => `.projects[].hours.${k}`),
    ].sort());

    // Everything planted, in the answer, in the errors and in the page as it is served.
    const never = [/zz/i, /98765|765\.25|87\.65|43\.21|654\.32|5432/, /off_track|outside|excluded/, new RegExp(`${hidden.id}|${secret.id}|${shown.id}|${companyId}|${users.owner!.userId}`)];
    const html = await app.request(`/portal/${p.portalToken}`, { headers: { accept: 'text/html' } });
    expect(html.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(html.headers.get('cache-control')).toBe('no-store');
    const wrong = [await visit(`/portal/${p.portalToken}x`), await visit(`/portal/${companyId}`), await visit(`/portal/${p.portalToken}/projects/${secret.id}`)];
    // Where the links lead is checked below.
    for (const said of [withoutTokens(text), await html.text(), ...await Promise.all(wrong.map((r) => r.text()))]) {
      for (const word of never) expect(said).not.toMatch(word);
    }

    expect(answer).toMatchObject({
      language: 'uk', company: 'Lumen Studio',
      decisions: [{ kind: 'quote', number: quote.number, about: 'Website and blog', project: null, total: 100, link: `/q/${quote.publicToken}` }],
      posts: [{ brand: 'Lumen', count: 2 }],
      toPay: [{ amount: 100, overdue: false }],
      projects: [{
        name: 'Website', requestLink: '/intake/requestformtoken', hours: { month: 5, total: 5 },
        status: { state: 'active', stages: { done: 1, total: 2 }, next: { name: 'Design', by: { day: day(20), past: false } }, finish: { day: day(60), past: false }, note: { text: 'The new photos look great.' } },
        stages: [{ name: 'Research', done: true }, { name: 'Design', done: false }],
      }],
    });
    expect(answer.documents.map((d) => [d.kind, d.status]).sort()).toEqual([['invoice', 'paid'], ['quote', 'declined']]);
    for (const link of [answer.decisions[0]!.link, answer.posts[0]!.link, answer.toPay[0]!.link, answer.documents[0]!.link, answer.projects[0]!.requestLink]) {
      expect((await visit(link!)).status, link!).toBe(200);
    }
  });

  it('a section that is off leaves nothing, not even an empty hint of a project', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId, { name: 'Website', targetDate: day(9) });
    await db().insert(schema.milestones).values({ projectId: p.id, name: 'Design', position: 1 });
    await log(p.id, await newTask(p.id, 'x'), 4);
    await newQuote(companyId);
    await newInvoice(companyId);
    const link = await set(companyId, { enabled: true, sections: ['status'], projectIds: [p.id] });
    expect(await page(link)).toMatchObject({ decisions: [], toPay: [], documents: [], posts: [], projects: [{ stages: null, hours: null }] });
    await set(companyId, { sections: ['milestones'] });
    expect((await page(link)).projects).toEqual([expect.objectContaining({ status: null, hours: null, stages: [{ name: 'Design', day: null, done: false }] })]);
    await set(companyId, { sections: ['content', 'invoices'] });
    expect(JSON.stringify(await page(link))).not.toContain('Website');
  });

  it('asks for money that is still owed, oldest first, less what a credit note took back', async () => {
    const companyId = await newCompany();
    const [later, late, credited] = [await newInvoice(companyId, { dueDate: day(10) }), await newInvoice(companyId, { dueDate: day(-2) }), await newInvoice(companyId)];
    expect((await owner.post(`/invoices/${later.id}/payments`, { amount: 40, date: day(0), method: 'bank', currency: 'EUR' })).status).toBeLessThan(300);
    await db().insert(schema.creditNotes).values({ invoiceId: credited.id, amount: '100', reason: 'x', date: day(0) } as typeof schema.creditNotes.$inferInsert);
    const p = await page(await set(companyId, { enabled: true }));
    expect(p.toPay.map((i) => [i.number, i.amount, i.overdue])).toEqual([[late.number, 100, true], [later.number, 60, false]]);
    expect(p.documents.map((d) => [d.number, d.status])).toEqual([[credited.number, 'paid']]);
  });

  it('a quote past its last day waits until the job marks it expired, as on its own page, and is not said to be valid', async () => {
    const companyId = await newCompany();
    const quote = await newQuote(companyId);
    await db().update(schema.quotes).set({ validUntil: day(-3) }).where(eq(schema.quotes.id, quote.id));
    const link = await set(companyId, { enabled: true });
    const waits = await page(link);
    expect(waits.decisions).toEqual([expect.objectContaining({ number: quote.number, validUntil: { day: day(-3), past: true } })]);
    expect(waits.documents).toEqual([]);
    expect((await json(visit(waits.decisions[0]!.link!))).quote.status).toBe('viewed');
    await db().update(schema.quotes).set({ status: 'expired' }).where(eq(schema.quotes.id, quote.id));
    expect(await page(link)).toMatchObject({ decisions: [], documents: [{ number: quote.number, status: 'expired' }] });
  });

  it('a change order waits for an answer beside the quotes, named as one, with nothing the team planned in it', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId, { name: 'New site' });
    const change = await newQuote(companyId, {
      kind: 'change_order', projectId: p.id, hours: 12.5, tasks: [{ title: 'ZZTASK', hours: 12.5 }], items: [{ description: '\nPrice page\nWith a filter', quantity: 1, unitPrice: 960 }],
    });
    const link = await set(companyId, { enabled: true });
    const waits = await page(link);
    expect(waits.decisions).toEqual([{ kind: 'change_order', number: change.number, about: 'Price page', project: null, total: 960, currency: 'EUR', validUntil: null, link: `/q/${change.publicToken}` }]);
    expect(withoutTokens(JSON.stringify(waits))).not.toMatch(/ZZ|12\.5/);
    // Its project is named while the page shows that project, and no longer.
    const named = async (change: Record<string, unknown>) => (await page(await set(companyId, change))).decisions[0]!.project;
    expect(await named({ projectIds: [p.id] })).toBeNull();
    expect(await named({ sections: ['decisions', 'status'] })).toBe('New site');
    await owner.patch(`/projects/${p.id}`, { visibility: 'private' });
    expect((await page(link)).decisions[0]!.project).toBeNull();
    expect((await owner.post(`/quotes/${change.id}/mark-accepted`, {})).status).toBe(200);
    expect(await page(link)).toMatchObject({ decisions: [], documents: [{ kind: 'change_order', number: change.number, status: 'accepted' }] });
  });

  it('dates a document by its answer or its last payment, and says when it is only the issue', async () => {
    const companyId = await newCompany();
    const old = { issueDate: day(-40), dueDate: day(-10) };
    const quote = () => newQuote(companyId, { issueDate: day(-40) });
    const [accepted, declined, unknown, lapsed] = [await quote(), await quote(), await quote(), await quote()];
    const at = new Date(`${day(-5)}T12:00:00Z`);
    await db().update(schema.quotes).set({ status: 'accepted', acceptedAt: at }).where(eq(schema.quotes.id, accepted.id));
    const no = await app.request(`/api/v1/q/${declined.publicToken}/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'decline', version: declined.version }),
    });
    expect(no.status, await no.clone().text()).toBe(200);
    await db().update(schema.activityLog).set({ createdAt: at }).where(and(eq(schema.activityLog.entityId, declined.id), eq(schema.activityLog.action, 'declined')));
    // Declined before answers were logged.
    await db().update(schema.quotes).set({ status: 'declined' }).where(eq(schema.quotes.id, unknown.id));
    await db().update(schema.quotes).set({ status: 'expired' }).where(eq(schema.quotes.id, lapsed.id));
    const [paid, credited] = [await newInvoice(companyId, old), await newInvoice(companyId, old)];
    for (const [amount, date] of [[60, day(-3)], [40, day(-8)]] as const) {
      expect((await owner.post(`/invoices/${paid.id}/payments`, { amount, date, method: 'bank', currency: 'EUR' })).status).toBeLessThan(300);
    }
    await db().insert(schema.creditNotes).values({ invoiceId: credited.id, amount: '100', reason: 'x', date: day(0) } as typeof schema.creditNotes.$inferInsert);
    const { documents } = await page(await set(companyId, { enabled: true }));
    const said = new Map(documents.map((d) => [d.number, [d.status, d.dateOf, d.date]]));
    expect([accepted, declined, unknown, lapsed, paid, credited].map((d) => said.get(d.number))).toEqual([
      ['accepted', 'answer', day(-5)], ['declined', 'answer', day(-5)], ['declined', 'issue', day(-40)], ['expired', 'issue', day(-40)],
      ['paid', 'payment', day(-3)], ['paid', 'issue', day(-40)],
    ]);
  });

  it('a stage is done when it is ticked, or when every task of it is finished, canceled and deleted ones aside', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId);
    const status = async (category: string) => (await db().select().from(schema.taskStatuses).where(and(eq(schema.taskStatuses.projectId, p.id), eq(schema.taskStatuses.category, category))))[0]!.id;
    const [todo, done, canceled] = [await status('todo'), await status('done'), await status('canceled')];
    const stage = async (position: number, name: string, tasks: string[], ticked = false) => {
      const [m] = await db().insert(schema.milestones).values({ projectId: p.id, name, targetDate: day(-4), done: ticked, position }).returning();
      const ids: string[] = [];
      for (const statusId of tasks) ids.push((await json(owner.post('/tasks', { projectId: p.id, title: 'x', milestoneId: m!.id, statusId }))).id);
      return ids;
    };
    await stage(0, 'ticked', [todo], true);
    await stage(1, 'finished', [done, done, canceled]);
    const [, left] = await stage(2, 'open but deleted', [done, todo]);
    expect((await owner.del(`/tasks/${left}`)).status).toBe(200);
    await stage(3, 'only canceled', [canceled]);
    await stage(4, 'empty', []);
    await stage(5, 'half', [done, todo]);
    const [project] = (await page(await set(companyId, { enabled: true, sections: ['status', 'milestones'], projectIds: [p.id] }))).projects;
    expect(project!.stages!.map((s) => [s.name, s.done])).toEqual([
      ['ticked', true], ['finished', true], ['open but deleted', true], ['only canceled', false], ['empty', false], ['half', false],
    ]);
    expect(project!.status).toMatchObject({ stages: { done: 3, total: 6 }, next: { name: 'only canceled' } });
  });

  it('with the stages off nothing of them is told, in the sentence about the project neither', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId, { name: 'Website', targetDate: day(60) });
    for (let i = 0; i < 13; i++) await db().insert(schema.milestones).values({ projectId: p.id, name: `ZZSTAGE ${i}`, targetDate: day(23), done: i < 7, position: i });
    const link = await set(companyId, { enabled: true, sections: ['status', 'milestones'], projectIds: [p.id] });
    const planted = [/ZZSTAGE/, new RegExp(day(23)), /:13\b/, /:7\b/];
    const body = async () => (await visit(`/portal/${link.portalToken}`)).text();
    const all = await body();
    for (const word of planted) expect(all).toMatch(word);
    await set(companyId, { sections: ['status'] });
    const without = await body();
    for (const word of planted) expect(without).not.toMatch(word);
    expect(JSON.parse(without).projects).toEqual([{
      name: 'Website', stages: null, hours: null, requestLink: null,
      status: { state: 'active', startsOn: null, stages: null, next: null, finish: { day: day(60), past: false }, note: null },
    }]);
  });

  it('says how a project stands by its state, and dates only what goes on', async () => {
    const companyId = await newCompany();
    const add = async (name: string, over: Record<string, unknown>, stages: [string, boolean][] = []) => {
      const p = await newProject(companyId, { name, ...over });
      if (over.status) await db().update(schema.projects).set({ status: over.status as string }).where(eq(schema.projects.id, p.id));
      for (const [i, [n, done]] of stages.entries()) await db().insert(schema.milestones).values({ projectId: p.id, name: n, done, targetDate: day(-1), position: i });
      return p.id as string;
    };
    const ids = [
      await add('a', { status: 'completed', targetDate: day(5) }, [['x', true]]), await add('b', { startDate: day(4) }), await add('c', { status: 'paused' }, [['x', false]]),
      await add('d', { targetDate: day(-1) }, [['x', false]]), await add('e', { status: 'archived' }, [['x', false]]),
    ];
    const { projects } = await page(await set(companyId, { enabled: true, sections: ['status', 'milestones'], projectIds: ids }));
    expect(projects.map((p) => [p.name, p.status!.state, p.status!.next, p.status!.finish])).toEqual([
      ['b', 'starting', null, null], ['c', 'paused', null, null],
      ['d', 'active', { name: 'x', by: { day: day(-1), past: true } }, { day: day(-1), past: true }],
      ['a', 'finished', null, null], ['e', 'closed', null, null],
    ]);
  });
});

describe('which projects are on it', () => {
  it('only a workspace project of this client, and it leaves at once when that ends (AE8)', async () => {
    const [companyId, other] = [await newCompany(), await newCompany({ name: 'Other' })];
    const [shown, secret, theirs] = [await newProject(companyId), await newProject(companyId, { visibility: 'private' }), await newProject(other)];
    const link = await set(companyId, { enabled: true, sections: ['status'], projectIds: [shown.id] });
    for (const id of [secret.id, theirs.id]) expect((await owner.patch(`/companies/${companyId}/portal`, { projectIds: [shown.id, id] })).status).toBe(422);
    expect((await owner.patch(`/companies/${companyId}/portal`, { projectIds: [ulid()] })).status).toBe(404);
    const names = async () => (await page(link)).projects.length;
    expect(await names()).toBe(1);

    // Private, then open again: it does not come back by itself.
    expect((await owner.patch(`/projects/${shown.id}`, { visibility: 'private' })).status).toBe(200);
    expect(await names()).toBe(0);
    await owner.patch(`/projects/${shown.id}`, { visibility: 'workspace' });
    expect(await names()).toBe(0);
    // To another client and back.
    await set(companyId, { projectIds: [shown.id] });
    expect(await names()).toBe(1);
    await owner.patch(`/projects/${shown.id}`, { companyId: other });
    expect(await names()).toBe(0);
    await owner.patch(`/projects/${shown.id}`, { companyId });
    expect(await names()).toBe(0);
    await set(companyId, { projectIds: [shown.id] });
    // Written past the service: the page looks for itself.
    await db().update(schema.projects).set({ visibility: 'private' }).where(eq(schema.projects.id, shown.id));
    expect(await names()).toBe(0);
    await db().update(schema.projects).set({ visibility: 'workspace' }).where(eq(schema.projects.id, shown.id));
    expect((await owner.del(`/projects/${shown.id}`)).status).toBe(200);
    expect(await names()).toBe(0);
  });

  it('made private at the very moment it is chosen, it is not shown', async () => {
    const companyId = await newCompany();
    const link = await set(companyId, { enabled: true, sections: ['status'] });
    for (let i = 0; i < 4; i++) {
      const p = await newProject(companyId);
      await Promise.all([owner.patch(`/companies/${companyId}/portal`, { projectIds: [p.id] }), owner.patch(`/projects/${p.id}`, { visibility: 'private' })]);
      await owner.patch(`/projects/${p.id}`, { visibility: 'workspace' });
      expect((await page(link)).projects).toEqual([]);
    }
  });

  it('is chosen among those the person may open; the rest stay as they are and are only counted', async () => {
    const companyId = await newCompany();
    const [a, b] = [await newProject(companyId, { name: 'Open' }), await newProject(companyId, { name: 'Closed to them' })];
    await set(companyId, { enabled: true, sections: ['status'], projectIds: [b.id] });
    const sales = await userWith(['crm.read', 'crm.write', 'finance.read']);
    const res = await sales.get(`/companies/${companyId}/portal`);
    expect(await res.text()).not.toMatch(/Closed to them|"Open"/);
    expect(await json(sales.get(`/companies/${companyId}/portal`))).toMatchObject({ projects: [], otherProjectsShown: 1 });
    expect((await json(sales.get(`/companies/${companyId}/portal/preview`))).projects).toEqual([]);
    expect((await sales.patch(`/companies/${companyId}/portal`, { projectIds: [a.id] })).status).toBe(404);
    expect((await sales.patch(`/companies/${companyId}/portal`, { projectIds: [] })).status).toBe(200);
    expect((await portal(companyId)).projects.filter((p) => p.shown).map((p) => p.id)).toEqual([b.id]);
  });
});

describe('the link', () => {
  it('one that is on already shows what it did, with no end; a new one ends in a year', async () => {
    const old = await newCompany();
    await db().update(schema.companies).set({ portalEnabled: true }).where(eq(schema.companies.id, old));
    const [quote, invoice] = [await newQuote(old), await newInvoice(old)];
    const before = await portal(old);
    expect(before).toMatchObject({ state: 'open', sections: ['decisions', 'invoices'], endsOn: null, language: null, lastOpenedAt: null });
    const seen = await page(before);
    expect([seen.decisions[0]!.number, seen.toPay[0]!.number, seen.projects, seen.posts]).toEqual([quote.number, invoice.number, [], []]);
    // Opening it, changing what it shows, and off and on again leave it without an end.
    expect((await portal(old)).lastOpenedAt).not.toBeNull();
    await set(old, { sections: ['invoices'] });
    await set(old, { enabled: false });
    expect(await set(old, { enabled: true })).toMatchObject({ endsOn: null, portalToken: before.portalToken });

    const fresh = await newCompany();
    await newInvoice(fresh, { language: 'uk' });
    const on = await set(fresh, { enabled: true });
    expect(on).toMatchObject({ language: 'uk', sections: ['decisions', 'invoices'], projects: [] });
    expect(Math.round((Date.parse(on.endsOn!) - Date.now()) / 86_400_000)).toBeGreaterThan(363);
    // A replaced old one is a new link, so it ends too.
    expect((await json(owner.post(`/companies/${old}/portal`, {}))).endsOn).not.toBeNull();
  });

  it('ended, replaced, off, and unknown answer the same', async () => {
    const companyId = await newCompany();
    const first = await set(companyId, { enabled: true, endsOn: day(30) });
    expect(await opens(first)).toBe(200);
    const replaced = await json(owner.post(`/companies/${companyId}/portal`, {}));
    expect(replaced).toMatchObject({ endsOn: day(30), lastOpenedAt: null, state: 'open' });
    const answers: Response[] = [await visit(`/portal/${first.portalToken}`), await visit('/portal/nothing')];
    await db().update(schema.clientPortals).set({ endsOn: day(-2) }).where(eq(schema.clientPortals.companyId, companyId));
    expect((await portal(companyId)).state).toBe('ended');
    answers.push(await visit(`/portal/${replaced.portalToken}`));
    // Extended, it opens again under the same address; its last day still counts.
    expect(await set(companyId, { endsOn: day(1) })).toMatchObject({ state: 'open', portalToken: replaced.portalToken });
    expect(await opens(replaced)).toBe(200);
    await set(companyId, { enabled: false });
    answers.push(await visit(`/portal/${replaced.portalToken}`));
    const said = await Promise.all(answers.map(async (r) => [r.status, r.headers.get('cache-control'), r.headers.get('x-robots-tag'), await r.text()]));
    expect(new Set(said.map((s) => JSON.stringify(s))).size).toBe(1);
    expect(said[0]).toEqual([404, 'private, no-store', 'noindex, nofollow', expect.any(String)]);

    // Switched on after it ended, it works: that is what was asked for.
    await db().update(schema.clientPortals).set({ endsOn: day(-2) }).where(eq(schema.clientPortals.companyId, companyId));
    expect((await set(companyId, { enabled: true })).state).toBe('open');
    expect((await owner.patch(`/companies/${companyId}/portal`, { endsOn: day(-3) })).status).toBe(400);
  });

  it('is looked up a limited number of times a minute from one address', async () => {
    const from = { 'x-forwarded-for': '10.9.9.9' };
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await visit(`/portal/guess${i}`, from)).status);
    expect(statuses.slice(0, 60).every((s) => s === 404)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  it('is read and changed by who may see the client\'s invoices, and its settings leave a trail without the address', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId);
    const link = await set(companyId, { enabled: true, sections: ['status'], projectIds: [p.id] });
    const noFinance = await userWith(['crm.read', 'crm.write']);
    for (const path of ['', '/preview']) expect((await noFinance.get(`/companies/${companyId}/portal${path}`)).status).toBe(403);
    const reader = await userWith(['crm.read', 'finance.read']);
    expect((await reader.get(`/companies/${companyId}/portal`)).status).toBe(200);
    expect((await reader.patch(`/companies/${companyId}/portal`, { enabled: false })).status).toBe(403);
    const trail = [await owner.get(`/audit/entity/company/${companyId}`), await owner.get(`/audit/entity/project/${p.id}`)];
    const [ofCompany, ofProject] = await Promise.all(trail.map((r) => r.text()));
    expect(ofCompany).toContain('portal_updated');
    expect(ofProject).toContain('client_page_added');
    expect(`${ofCompany}${ofProject}`).not.toContain(link.portalToken);
  });

  it('says when the client opened it, not when the team did; a preview opens nothing', async () => {
    const companyId = await newCompany();
    const quote = await newQuote(companyId);
    const link = await set(companyId, { enabled: true });
    expect((await visit(`/portal/${link.portalToken}`, { cookie: users.owner!.cookie })).status).toBe(200);
    const preview: ClientPage = await json(owner.get(`/companies/${companyId}/portal/preview`));
    expect(preview.decisions).toEqual([expect.objectContaining({ number: quote.number, link: null })]);
    expect((await portal(companyId)).lastOpenedAt).toBeNull();
    expect((await json(owner.get(`/quotes/${quote.id}`))).status).toBe('sent');
    const { version } = await json(owner.get(`/companies/${companyId}`));
    await page(link);
    expect((await portal(companyId)).lastOpenedAt).not.toBeNull();
    // The client looking is no edit of the client's record.
    expect((await json(owner.get(`/companies/${companyId}`))).version).toBe(version);
    // Off, it can still be looked at before it is switched on again.
    await set(companyId, { enabled: false });
    expect((await owner.get(`/companies/${companyId}/portal/preview`)).status).toBe(200);
  });
});

describe('deciding', () => {
  it('stays on the document: whoever has only the link reads, and cannot accept (AE7)', async () => {
    await setTestSmtp(true);
    const companyId = await newCompany({ billingEmail: 'anna@lumen.test' });
    await newQuote(companyId);
    const p = await page(await set(companyId, { enabled: true }));
    const at = p.decisions[0]!.link!;
    const { quote, acceptance } = await json(visit(at));
    expect(acceptance.code).toBe(true);
    const accept = (body: Record<string, unknown>) => app.request(`/api/v1${at}/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'accept', version: quote.version, ...body }),
    });
    for (const body of [{}, { code: '000000' }]) expect((await accept(body)).status).toBe(422);
    expect((await json(visit(at))).quote.status).toBe('viewed');
    // And the page itself takes no answer of any kind.
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const res = await app.request(`/portal/${(await portal(companyId)).portalToken}`, { method, headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status, method).toBe(404);
    }
  });

  it('opens posts through a live approval link, and tells the team what no link holds', async () => {
    const companyId = await newCompany();
    const [p, other] = [await newProject(companyId), await newProject(companyId)];
    const { items } = await newPosts(p.id, 'Blog', 3);
    await newPosts(other.id, 'Unseen', 1);
    const link = await set(companyId, { enabled: true, sections: ['content'], projectIds: [p.id] });
    expect(link.postsWithoutLink).toEqual([{ brand: 'Blog', posts: 3 }]);
    expect((await page(link)).posts).toEqual([]);
    const two = await reviewLink(items.slice(0, 2));
    await reviewLink(items.slice(0, 1));
    // The smaller link adds nothing to the fuller one.
    expect((await page(link)).posts).toEqual([{ brand: 'Blog', count: 2, link: new URL(two.url).pathname }]);
    // In the client's language, when the team set one.
    await set(companyId, { language: 'uk' });
    expect((await page(link)).posts[0]!.link).toBe(`${new URL(two.url).pathname}?lang=uk`);
    expect((await portal(companyId)).postsWithoutLink).toEqual([{ brand: 'Blog', posts: 1 }]);
    expect((await owner.del(`/content/review-links/${two.id}`)).status).toBe(200);
    expect((await page(link)).posts).toEqual([expect.objectContaining({ count: 1 })]);
    await db().update(schema.contentReviewLinks).set({ expiresAt: sql`now() - interval '1 minute'` });
    expect((await page(link)).posts).toEqual([]);
  });
});

describe('the note for the client', () => {
  it('is written by the project\'s lead or admin, while its status is on the client\'s page', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId, { leadId: users.member!.userId });
    await db().insert(schema.projectMembers).values([{ projectId: p.id, userId: users.member!.userId, role: 'member' }, { projectId: p.id, userId: users.guest!.userId, role: 'viewer' }]).onConflictDoNothing();
    const [lead, guest] = [reqAs(users.member!.cookie), reqAs(users.guest!.cookie)];
    const colleague = await userWith(['projects.read']);
    const read = (as: ReturnType<typeof reqAs>) => json(as.get(`/projects/${p.id}/client-note`));
    const write = async (as: ReturnType<typeof reqAs>, note: string | null) => (await as.put(`/projects/${p.id}/client-note`, { note })).status;
    expect(await read(owner)).toEqual({ shown: false, note: null, noteShown: false, canWrite: false, settingsOf: null });
    expect(await write(owner, 'Hello')).toBe(422);

    await set(companyId, { enabled: true, sections: ['status', 'hours'], projectIds: [p.id] });
    expect(await read(owner)).toMatchObject({ shown: true, noteShown: true, canWrite: true, settingsOf: companyId });
    expect(await read(colleague)).toEqual({ shown: true, note: null, noteShown: true, canWrite: false, settingsOf: null });
    expect(await read(guest)).toMatchObject({ shown: false, canWrite: false });
    expect(await write(colleague, 'Hello')).toBe(403);
    expect(await write(lead, 'We are waiting for your photos.')).toBe(200);
    expect(await read(colleague)).toMatchObject({ note: { text: 'We are waiting for your photos.' } });
    expect(await (await owner.get(`/audit/entity/project/${p.id}`)).text()).toContain('client_note_set');
    expect(await write(lead, '')).toBe(200);
    expect((await read(lead)).note).toBeNull();

    // Kept while the status is off, and told apart from one the client reads.
    expect(await write(lead, 'See you on Thursday.')).toBe(200);
    const link = await set(companyId, { sections: ['hours'] });
    expect(await read(owner)).toMatchObject({ shown: true, note: { text: 'See you on Thursday.' }, noteShown: false, canWrite: false });
    expect(JSON.stringify(await page(link))).not.toContain('Thursday');
    await set(companyId, { enabled: false });
    expect((await read(owner)).shown).toBe(false);
  });
});

it('the tools that carry the page or its address stay out of an agent\'s run log', () => {
  for (const tool of ['get_client_portal', 'set_client_portal', 'renew_client_portal_link']) expect(isPrivateTool(`mcp__ordi__${tool}`), tool).toBe(true);
});

describe('who is given the address', () => {
  const sales = () => userWith(['crm.read', 'crm.write', 'finance.read', 'projects.read']);

  it('only who may open all the page opens: posts are approved by who holds their link', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId);
    await reviewLink((await newPosts(p.id, 'Held', 1)).items);
    const seller = await sales();
    const read = async (as: ReturnType<typeof reqAs>) => (await json(as.get(`/companies/${companyId}/portal`))).url;
    const change = async (as: ReturnType<typeof reqAs>, body: Record<string, unknown>) => (await as.patch(`/companies/${companyId}/portal`, body)).status;
    expect(await change(seller, { enabled: true, sections: ['invoices', 'status'], projectIds: [p.id] })).toBe(200);
    expect(await read(seller)).toMatch(/\/portal\//);
    // They know the address, so they cannot be the one who puts posts behind it.
    expect(await change(seller, { sections: ['content'] })).toBe(403);
    await set(companyId, { sections: ['invoices', 'content'] });
    expect(await read(owner)).toMatch(/\/portal\//);
    expect(await read(seller)).toBeNull();
    expect((await json(seller.post(`/companies/${companyId}/portal`, {}))).portalToken).toBeNull();
    expect(await change(seller, { sections: ['invoices'] })).toBe(200);

    // A read-only token of the owner reads the settings, and no address that approves.
    await set(companyId, { sections: ['content'] });
    await db().insert(schema.apiTokens).values({ id: ulid(), userId: users.owner!.userId, name: 'ro', prefix: 'ro', hash: sha256('ro-token'), scopes: ['crm.read', 'finance.read', 'projects.read'], readOnly: true });
    const readOnly = await app.request(`/api/v1/companies/${companyId}/portal`, { headers: { authorization: 'Bearer ro-token' } });
    expect(readOnly.status).toBe(200);
    expect((await json(readOnly)).url).toBeNull();
    for (const path of ['/companies', `/companies/${companyId}`]) expect(await (await owner.get(path)).text()).not.toMatch(/"portalToken":"/);
  });

  it('not somebody the page shows a project they cannot open, who cannot show more of it either', async () => {
    const companyId = await newCompany();
    const p = await newProject(companyId);
    await set(companyId, { enabled: true, sections: ['status'], projectIds: [p.id] });
    const accountant = await userWith(['crm.read', 'crm.write', 'finance.read']);
    expect(await json(accountant.get(`/companies/${companyId}/portal`))).toMatchObject({ url: null, portalToken: null, otherProjectsShown: 1 });
    expect((await accountant.patch(`/companies/${companyId}/portal`, { sections: ['status', 'hours'] })).status).toBe(403);
    expect((await accountant.patch(`/companies/${companyId}/portal`, { sections: ['status', 'invoices'] })).status).toBe(200);
    expect((await accountant.patch(`/companies/${companyId}/portal`, { enabled: false })).status).toBe(200);
  });
});
