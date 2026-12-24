/**
 * What a client sees by link: the portal and the public invoice and quote
 * pages show documents that were sent, never a draft, and the portal is
 * switched per client by someone who may see those documents.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { json, reqAs, resetDb, seedRolesAndUsers, userWith } from './helpers';
import { seedChartOfAccounts } from '../seed-baseline';
import { runQuoteExpiry } from '../workers/scheduled';
import { isPrivateTool } from '../domains/agents/private-tools';

let owner: ReturnType<typeof reqAs>;
let anyone: ReturnType<typeof reqAs>;
let companyId: string;

const newInvoice = async (send = true) => {
  const { id } = await json(owner.post('/invoices', {
    companyId, issueDate: '2026-12-01', items: [{ description: 'Design', quantity: 1, unitPrice: 100 }],
  }));
  if (send) expect((await owner.post(`/invoices/${id}/mark-sent`)).status).toBe(200);
  return json(owner.get(`/invoices/${id}`));
};
const newQuote = async (status = 'draft') => {
  const { id } = await json(owner.post('/quotes', {
    companyId, issueDate: '2026-12-01', items: [{ description: 'Design', quantity: 1, unitPrice: 100 }],
  }));
  if (status !== 'draft') await getDb().db.update(schema.quotes).set({ status }).where(eq(schema.quotes.id, id));
  return json(owner.get(`/quotes/${id}`));
};
const statusOf = async (path: string) => (await anyone.get(path)).status;

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  anyone = reqAs('');
  companyId = (await json(owner.post('/companies', { name: 'Acme', status: 'active' }))).id;
});

describe('the public page of a document', () => {
  it('opens once the invoice is sent, not while it is a draft', async () => {
    const draft = await newInvoice(false);
    expect(await statusOf(`/i/${draft.publicToken}`)).toBe(404);
    expect(await statusOf(`/i/${draft.publicToken}/pdf`)).toBe(404);
    // The refused visit is not a view either.
    expect((await json(owner.get(`/invoices/${draft.id}`))).viewedAt).toBeNull();

    await owner.post(`/invoices/${draft.id}/mark-sent`);
    expect(await statusOf(`/i/${draft.publicToken}`)).toBe(200);
    expect(await statusOf(`/i/${draft.publicToken}/pdf`)).toBe(200);
  });

  it('a canceled invoice keeps its page only if the client ever got it', async () => {
    const [sent, draft] = [await newInvoice(), await newInvoice(false)];
    for (const { id } of [sent, draft]) expect((await owner.post(`/invoices/${id}/cancel`)).status).toBe(200);
    expect(await statusOf(`/i/${sent.publicToken}`)).toBe(200);
    expect(await statusOf(`/i/${draft.publicToken}`)).toBe(404);
  });

  it('a draft quote has no page, no PDF and takes no decision', async () => {
    const q = await newQuote();
    expect(await statusOf(`/q/${q.publicToken}`)).toBe(404);
    expect(await statusOf(`/q/${q.publicToken}/pdf`)).toBe(404);
    expect((await anyone.post(`/q/${q.publicToken}/decision`, { decision: 'accept' })).status).toBe(404);
  });

  it('a quote can be accepted through its last day and expires the day after', async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const [last, past, answered] = [await newQuote('viewed'), await newQuote('sent'), await newQuote('accepted')];
    const { db } = getDb();
    await db.update(schema.quotes).set({ validUntil: day(0) }).where(eq(schema.quotes.id, last.id));
    for (const { id } of [past, answered]) await db.update(schema.quotes).set({ validUntil: day(-1) }).where(eq(schema.quotes.id, id));
    await runQuoteExpiry();
    const status = async (id: string) => (await json(owner.get(`/quotes/${id}`))).status;
    expect([await status(last.id), await status(past.id), await status(answered.id)]).toEqual(['viewed', 'expired', 'accepted']);
  });

  it('two answers to a quote at once: the first one counts', async () => {
    const q = await newQuote('sent');
    const { version } = (await json(anyone.get(`/q/${q.publicToken}`))).quote;
    const answers = await Promise.all([
      anyone.post(`/q/${q.publicToken}/decision`, { decision: 'accept', version }),
      anyone.post(`/q/${q.publicToken}/decision`, { decision: 'decline', comment: 'Too much', version }),
      anyone.get(`/q/${q.publicToken}`),
    ]);
    expect(answers.slice(0, 2).map((r) => r.status).sort()).toEqual([200, 422]);
    const status = (await json(owner.get(`/quotes/${q.id}`))).status;
    expect(status).toBe(answers[0]!.status === 200 ? 'accepted' : 'declined');
  });
});

describe('the client portal', () => {
  it('is off until switched on, keeps its address through off and on, and gets a new one when asked', async () => {
    const { portalToken } = await json(owner.get(`/companies/${companyId}/portal`));
    expect(await statusOf(`/portal/${portalToken}`)).toBe(404);

    const on = await json(owner.patch(`/companies/${companyId}/portal`, { enabled: true }));
    expect(on).toMatchObject({ portalToken, portalEnabled: true });
    expect(on.url).toMatch(new RegExp(`/portal/${portalToken}$`));
    expect(await statusOf(`/portal/${portalToken}`)).toBe(200);

    await owner.patch(`/companies/${companyId}/portal`, { enabled: false });
    expect(await statusOf(`/portal/${portalToken}`)).toBe(404);
    expect((await json(owner.patch(`/companies/${companyId}/portal`, { enabled: true }))).portalToken).toBe(portalToken);

    const renewed = await json(owner.post(`/companies/${companyId}/portal`, {}));
    expect(renewed.portalEnabled).toBe(true);
    expect(await statusOf(`/portal/${portalToken}`)).toBe(404);
    expect(await statusOf(`/portal/${renewed.portalToken}`)).toBe(200);
  });

  it('lists sent documents only, each with a link that opens', async () => {
    const [sent, draft] = [await newInvoice(), await newInvoice(false)];
    const [openQuote, draftQuote] = [await newQuote('sent'), await newQuote()];
    const { portalToken } = await json(owner.patch(`/companies/${companyId}/portal`, { enabled: true }));
    const portal = await json(anyone.get(`/portal/${portalToken}`));
    const listed = [...portal.toPay, ...portal.decisions, ...portal.documents];
    const numbers = listed.map((d: any) => d.number);
    expect(numbers).toEqual(expect.arrayContaining([sent.number, openQuote.number]));
    expect(numbers).not.toContain(draft.number);
    expect(numbers).not.toContain(draftQuote.number);
    for (const d of listed) expect(await statusOf(d.link), d.number).toBe(200);
  });

  it('keeps its address out of the run log of an agent that switched it', () => {
    for (const tool of ['set_client_portal', 'renew_client_portal_link']) expect(isPrivateTool(`mcp__ordi__${tool}`), tool).toBe(true);
  });

  it('is switched, and its address shown, only to someone who may see invoices', async () => {
    const sales = await userWith(['crm.read', 'crm.write']);
    expect((await sales.patch(`/companies/${companyId}/portal`, { enabled: true })).status).toBe(403);
    expect((await sales.post(`/companies/${companyId}/portal`, {})).status).toBe(403);
    const { portalToken } = await json(owner.get(`/companies/${companyId}/portal`));
    const seen = [
      await sales.get(`/companies/${companyId}`), await sales.get('/companies'), await sales.get(`/companies/${companyId}/overview`),
      await sales.patch(`/companies/${companyId}`, { domain: 'acme.test' }), await sales.patch(`/companies/${companyId}`, { domain: 'x.test', version: 0 }),
    ];
    expect(seen.map((r) => r.status)).toEqual([200, 200, 200, 200, 409]);
    for (const res of seen) expect(await res.text()).not.toContain(portalToken);
  });
});
