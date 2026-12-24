/**
 * A quote from draft to invoice (PRD §11.2): what may change once it is out,
 * a send that races an edit or the client's answer, marking as sent, and a
 * conversion that takes everything over and happens once.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { getDb, schema, eq, and } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, reqAs, json, setTestSmtp, userWith } from './helpers';
import { seedChartOfAccounts } from '../seed-baseline';

const sendMail = vi.fn(async (_msg: unknown): Promise<unknown> => ({ messageId: '<fake@ordi.test>' }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail, verify: async () => true }) },
}));

let owner: ReturnType<typeof reqAs>;
const anyone = reqAs('');
let companyId: string;
let vat: string;
const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function newQuote(over: Record<string, unknown> = {}, sent = false): Promise<any> {
  const { id } = await json(owner.post('/quotes', {
    companyId, issueDate: '2026-12-01', validUntil: '2099-01-31', currency: 'EUR', language: 'uk',
    items: [{ description: 'Design', quantity: 2, unitPrice: 100, taxRateId: vat }], ...over,
  }));
  if (sent) expect((await owner.post(`/quotes/${id}/mark-sent`)).status).toBe(200);
  return json(owner.get(`/quotes/${id}`));
}
const read = (id: string) => json(owner.get(`/quotes/${id}`));
/** The client opens the page, then answers what it says. */
const page = async (q: any) => (await json(anyone.get(`/q/${q.publicToken}`))).quote;
const answer = async (q: any, decision: 'accept' | 'decline', comment = '') => {
  const { quote, acceptance } = await json(anyone.get(`/q/${q.publicToken}`));
  const { version } = quote;
  let code: string | undefined;
  if (decision === 'accept' && acceptance?.code) {
    // A mail server is set: the acceptance takes the code it sends (quote-codes.test.ts).
    expect((await anyone.post(`/q/${q.publicToken}/code`, { address: acceptance.addresses[0].id, version })).status).toBe(200);
    code = (sendMail.mock.calls.at(-1)![0] as { subject: string }).subject.slice(0, 6);
  }
  return anyone.post(`/q/${q.publicToken}/decision`, { decision, comment, version, code });
};


beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  owner = reqAs((await seedRolesAndUsers()).owner!.cookie);
  companyId = (await json(owner.post('/companies', { name: 'Acme', status: 'active', billingEmail: 'billing@acme.test', paymentTermsDays: 30 }))).id;
  vat = (await json(owner.post('/tax-rates', { name: 'VAT', ratePercent: 20 }))).id;
  await setTestSmtp(false);
});
afterAll(async () => { await setTestSmtp(false); });

describe('editing', () => {
  it('a draft changes freely and its totals follow', async () => {
    const q = await newQuote();
    expect(q).toMatchObject({ status: 'draft', companyName: 'Acme', taxRateLabel: 'VAT 20%', invoice: null, sends: [], markedSentAt: null });
    expect(q.total).toBe('240.00');
    const edited = await json(owner.patch(`/quotes/${q.id}`, {
      version: q.version, currency: 'USD', discountType: 'percent', discountValue: 10, items: [{ description: 'Build', quantity: 1, unitPrice: 500, taxRateId: vat }],
    }));
    expect(edited).toMatchObject({ currency: 'USD', subtotal: '500.00', taxTotal: '90.00', total: '540.00' });
    expect(edited.items).toHaveLength(1);
    expect((await owner.patch(`/quotes/${q.id}`, { version: q.version, notes: 'late' })).status).toBe(409);
  });

  it('once sent, dates and wording change but the offer does not', async () => {
    const q = await newQuote({ discountType: 'percent', discountValue: 5 }, true);
    // The form sends every field back; the same values are no change.
    const res = await owner.patch(`/quotes/${q.id}`, { validUntil: '2099-02-28', notes: 'New note', currency: 'EUR', discountType: 'percent', discountValue: 5 });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ validUntil: '2099-02-28', notes: 'New note', total: q.total, status: 'sent' });
    for (const body of [{ items: [{ description: 'x', quantity: 1, unitPrice: 1 }] }, { currency: 'USD' }, { discountValue: 50 }, { discountType: 'none' }]) {
      expect((await owner.patch(`/quotes/${q.id}`, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await read(q.id)).total).toBe(q.total);
  });

  it('an answered or expired quote is closed: no edit, no send', async () => {
    const [accepted, declined, expired] = [await newQuote({}, true), await newQuote({}, true), await newQuote({}, true)];
    expect((await answer(accepted, 'accept')).status).toBe(200);
    expect((await answer(declined, 'decline', 'Too expensive')).status).toBe(200);
    await getDb().db.update(schema.quotes).set({ status: 'expired' }).where(eq(schema.quotes.id, expired.id));
    for (const { id } of [accepted, declined, expired]) {
      expect((await owner.patch(`/quotes/${id}`, { notes: 'x' })).status).toBe(422);
      expect((await owner.post(`/quotes/${id}/send`, {})).status).toBe(422);
      expect((await owner.post(`/quotes/${id}/mark-sent`)).status).toBe(422);
    }
    expect(await read(declined.id)).toMatchObject({ status: 'declined', declineComment: 'Too expensive' });
    expect((await read(declined.id)).declinedAt).toBeTruthy();
    expect((await read(accepted.id)).acceptedBy).toBeNull();
  });
});

describe('sending', () => {
  beforeAll(async () => {
    await owner.patch('/settings/integrations-config', { smtp: { host: 'smtp.test.local', port: 587, secure: false, user: 'ordi', pass: 'secret', from: 'ordi <billing@kdn.test>' } });
  });
  afterAll(async () => { await setTestSmtp(false); });
  beforeEach(() => { sendMail.mockReset(); sendMail.mockResolvedValue({ messageId: '<fake@ordi.test>' }); });

  it('the preview is what goes out, and the send is recorded with its address', async () => {
    const q = await newQuote();
    const preview = await json(owner.get(`/quotes/${q.id}/send-preview`));
    expect(preview).toMatchObject({ mailConfigured: true, from: 'ordi <billing@kdn.test>', to: 'billing@acme.test', attachment: `${q.number}.pdf`, canSend: true });
    expect(preview.link).toContain(`/q/${q.publicToken}`);
    const sent = await json(owner.post(`/quotes/${q.id}/send`, { to: 'cfo@acme.test' }));
    expect(sent).toMatchObject({ status: 'sent', delivery: { to: 'cfo@acme.test', subject: preview.subject } });
    expect(sent.sends.map((s: any) => s.to)).toEqual(['cfo@acme.test']);
    // The client opens it: the page knows when.
    expect((await anyone.get(`/q/${q.publicToken}`)).status).toBe(200);
    const viewed = await read(q.id);
    expect(viewed.status).toBe('viewed');
    expect(viewed.viewedAt).toBeTruthy();
    // Sending again keeps it viewed.
    expect(await json(owner.post(`/quotes/${q.id}/send`, {}))).toMatchObject({ status: 'viewed' });
  });

  it('a draft edited while the mail goes out stays a draft, and the sender is told', async () => {
    const q = await newQuote();
    sendMail.mockImplementationOnce(async () => {
      await owner.patch(`/quotes/${q.id}`, { items: [{ description: 'Design', quantity: 1, unitPrice: 999 }] });
      return { messageId: 'x' };
    });
    const res = await owner.post(`/quotes/${q.id}/send`, {});
    expect(res.status).toBe(422);
    expect((await json(res)).error.details).toMatchObject({ code: 'changed_while_sending', to: 'billing@acme.test' });
    const after = await read(q.id);
    expect(after).toMatchObject({ status: 'draft', total: '999.00' });
    expect(after.sends).toHaveLength(1);
    expect((await anyone.get(`/q/${q.publicToken}`)).status).toBe(404);
  });

  it('an answer given while a repeated mail goes out stands', async () => {
    const q = await newQuote({}, true);
    sendMail.mockImplementationOnce(async () => { await answer(q, 'accept'); return { messageId: 'x' }; });
    const res = await owner.post(`/quotes/${q.id}/send`, {});
    expect(res.status).toBe(422);
    expect((await json(res)).error.message).toContain('accepted while it was being emailed');
    const after = await read(q.id);
    expect(after.status).toBe('accepted');
    expect(after.sends).toHaveLength(1);
  });

  it('marking as sent mails nothing, opens the public page and works on a draft only', async () => {
    const q = await newQuote({}, true);
    expect(sendMail).not.toHaveBeenCalled();
    expect(q).toMatchObject({ status: 'sent', sends: [] });
    expect(q.markedSentAt).toBeTruthy();
    expect((await anyone.get(`/q/${q.publicToken}`)).status).toBe(200);
    expect((await owner.post(`/quotes/${q.id}/mark-sent`)).status).toBe(422);
  });
});

describe('the client answers what they read', () => {
  it('an answer to a page opened before an edit is refused; after reading again it counts', async () => {
    const q = await newQuote({ terms: 'Half up front' }, true);
    // Two opens at once give both readers a version they can answer with.
    const [a, b] = await Promise.all([page(q), page(q)]);
    expect(a.version).toBe(b.version);
    await owner.patch(`/quotes/${q.id}`, { terms: 'All up front' });
    const decide = (version?: number) => anyone.post(`/q/${q.publicToken}/decision`, { decision: 'accept', version });
    // An answer that names no version may be to any text, so it is refused too.
    for (const refused of [await decide(a.version), await decide()]) {
      expect(refused.status).toBe(409);
      expect((await json(refused)).error.details.code).toBe('quote_changed');
    }
    expect((await read(q.id)).status).toBe('viewed');
    const again = await page(q);
    expect(again.terms).toBe('All up front');
    expect((await decide(again.version)).status).toBe(200);
  });

  it('an edit that lands while the page opens never pairs the old terms with the new version', async () => {
    const q = await newQuote({ terms: 'Old terms' }, true);
    let opened: Promise<any>;
    await getDb().db.transaction(async (tx) => {
      await tx.update(schema.quotes).set({ terms: 'New terms' }).where(eq(schema.quotes.id, q.id));
      // Opens while the edit is not committed yet, and has to wait for it.
      opened = page(q);
      await new Promise((r) => setTimeout(r, 300));
    });
    const seen = await opened!;
    const now = await read(q.id);
    expect([seen.terms, seen.version, seen.status]).toEqual(['New terms', now.version, 'viewed']);
  });
});

describe('turning a quote into an invoice', () => {
  it('takes everything over, dates it today and links both ways', async () => {
    const q = await newQuote({
      discountType: 'fixed', discountValue: 20, notes: 'Thanks', terms: 'Half up front',
      items: [{ description: 'Design', quantity: 2, unitPrice: 100, taxRateId: vat }, { description: 'Hosting', quantity: 1, unitPrice: 50 }],
    }, true);
    await answer(q, 'accept');
    // A rate edited after the client agreed changes nothing they agreed to.
    await owner.patch(`/tax-rates/${vat}`, { ratePercent: 25 });
    const { id } = await json(owner.post(`/quotes/${q.id}/convert`));
    await owner.patch(`/tax-rates/${vat}`, { ratePercent: 20 });
    const inv = await json(owner.get(`/invoices/${id}`));
    expect(inv).toMatchObject({
      status: 'draft', source: 'quote', companyId, currency: 'EUR', language: 'uk', issueDate: today(), dueDate: inDays(30),
      discountType: 'fixed', discountValue: '20.00', subtotal: q.subtotal, taxTotal: q.taxTotal, total: q.total, notes: 'Thanks', terms: 'Half up front',
      quote: { id: q.id, number: q.number },
    });
    expect(inv.items.map((i: any) => [i.description, Number(i.quantity), i.unitPrice, i.taxRateId])).toEqual([['Design', 2, '100.00', vat], ['Hosting', 1, '50.00', null]]);
    expect((await read(q.id)).invoice).toEqual({ id, number: inv.number });
  });

  it('agreed by phone: a sent quote is marked accepted by whoever converts it', async () => {
    const q = await newQuote({}, true);
    expect((await owner.post(`/quotes/${q.id}/convert`)).status).toBe(201);
    const after = await read(q.id);
    expect(after.status).toBe('accepted');
    expect(after.acceptedAt).toBeTruthy();
    expect(after.acceptedBy).toBeTruthy();
    const events = await getDb().db.select().from(schema.events).where(and(eq(schema.events.aggregateId, q.id), eq(schema.events.type, 'quote.accepted')));
    expect(events).toHaveLength(1);
    // The client's own button finds it decided.
    expect((await answer(q, 'decline')).status).toBe(422);
  });

  it('pressed twice at once makes one invoice', async () => {
    const q = await newQuote({}, true);
    const answers = await Promise.all([1, 2, 3].map(() => owner.post(`/quotes/${q.id}/convert`)));
    expect(answers.map((r) => r.status).sort()).toEqual([201, 422, 422]);
    const made = await getDb().db.select({ id: schema.invoices.id }).from(schema.invoices).where(eq(schema.invoices.quoteId, q.id));
    expect(made).toHaveLength(1);
  });

  it('a deleted invoice frees the quote; a draft, declined or expired one is not convertible', async () => {
    const q = await newQuote({}, true);
    const { id } = await json(owner.post(`/quotes/${q.id}/convert`));
    expect((await owner.del(`/invoices/${id}`)).status).toBe(200);
    expect((await read(q.id)).invoice).toBeNull();
    expect((await owner.post(`/quotes/${q.id}/convert`)).status).toBe(201);

    const declined = await newQuote({}, true);
    await answer(declined, 'decline');
    const expired = await newQuote({}, true);
    await getDb().db.update(schema.quotes).set({ status: 'expired' }).where(eq(schema.quotes.id, expired.id));
    for (const { id: other } of [await newQuote(), declined, expired]) expect((await owner.post(`/quotes/${other}/convert`)).status).toBe(422);
  });
});

describe('an invoice written by hand for a quote', () => {
  const byHand = (quoteId: string, over: Record<string, unknown> = {}) => owner.post('/invoices', {
    companyId, quoteId, issueDate: '2026-12-01', items: [{ description: 'Design', quantity: 1, unitPrice: 100 }], ...over,
  });

  it('takes the quote\'s one place, whichever way the other one is made', async () => {
    const q = await newQuote({}, true);
    const res = await byHand(q.id);
    expect(res.status).toBe(201);
    const { id } = await json(res);
    expect((await read(q.id)).invoice?.id).toBe(id);
    expect((await json(owner.get(`/invoices/${id}`))).quote?.id).toBe(q.id);
    for (const again of [await byHand(q.id), await owner.post(`/quotes/${q.id}/convert`)]) {
      expect(again.status).toBe(422);
      expect((await json(again)).error.details).toMatchObject({ code: 'already_converted', invoiceId: id });
    }
    // Deleted, it frees the quote.
    await owner.del(`/invoices/${id}`);
    expect((await owner.post(`/quotes/${q.id}/convert`)).status).toBe(201);
    expect((await byHand(q.id)).status).toBe(422);
  });

  it('at the same moment as a conversion, one of them wins', async () => {
    const q = await newQuote({}, true);
    const answers = await Promise.all([byHand(q.id), owner.post(`/quotes/${q.id}/convert`), byHand(q.id)]);
    expect(answers.map((r) => r.status).sort()).toEqual([201, 422, 422]);
  });

  it('an invoice from before the quote knew of it counts as well', async () => {
    const q = await newQuote({}, true);
    const { id } = await json(byHand(q.id));
    await getDb().db.update(schema.quotes).set({ convertedInvoiceId: null }).where(eq(schema.quotes.id, q.id));
    expect((await read(q.id)).invoice?.id).toBe(id);
    expect((await owner.post(`/quotes/${q.id}/convert`)).status).toBe(422);
  });

  it('a deleted quote or another client\'s is refused, and no invoice is left behind', async () => {
    const q = await newQuote({}, true);
    const other = (await json(owner.post('/companies', { name: 'Other', status: 'active' }))).id;
    expect((await byHand(q.id, { companyId: other })).status).toBe(400);
    await owner.del(`/quotes/${q.id}`);
    expect((await byHand(q.id)).status).toBe(404);
    expect(await getDb().db.select().from(schema.invoices).where(eq(schema.invoices.quoteId, q.id))).toHaveLength(0);
  });
});

describe('who may do what', () => {
  it('a project someone cannot open cannot be set, but stays where it is', async () => {
    const { data: types } = await json(owner.get('/project-types'));
    const projectTypeId = types.find((x: any) => x.revenueSource === 'client_billing').id;
    const project = async (key: string, visibility: string) => (await json(owner.post('/projects', { name: key, key, projectTypeId, visibility, companyId }))).id;
    const [hidden, open] = [await project('HID', 'private'), await project('OPN', 'workspace')];
    const writer = await userWith(['finance.read', 'finance.write', 'projects.read']);
    const create = (projectId: string) => writer.post('/quotes', { companyId, projectId, issueDate: '2026-12-01' });
    const refused = await create(hidden);
    expect(refused.status).toBe(400);
    // The same words as for an id that does not exist.
    expect(await json(refused)).toEqual(await json(create(ulid())));
    expect((await create(open)).status).toBe(201);

    const q = await newQuote({ projectId: open }, true);
    expect((await writer.patch(`/quotes/${q.id}`, { projectId: hidden })).status).toBe(400);
    expect((await read(q.id)).projectId).toBe(open);
    // Nor by way of an invoice written for the quote, which stays free for one that may.
    const forQuote = (projectId: string) => writer.post('/invoices', { companyId, quoteId: q.id, projectId, issueDate: '2026-12-01', items: [{ description: 'Design', quantity: 1, unitPrice: 100 }] });
    expect((await forQuote(hidden)).status).toBe(400);
    expect((await read(q.id)).invoice).toBeNull();
    expect((await forQuote(open)).status).toBe(201);

    const theirs = await newQuote({ projectId: hidden }, true);
    expect((await writer.patch(`/quotes/${theirs.id}`, { projectId: hidden, notes: 'Hi' })).status).toBe(200);
    const { id } = await json(writer.post(`/quotes/${theirs.id}/convert`));
    expect((await json(owner.get(`/invoices/${id}`))).projectId).toBe(hidden);
  });

  it('a project is the client\'s own, also when it changes hands before the invoice', async () => {
    const { data: types } = await json(owner.get('/project-types'));
    const projectTypeId = types.find((x: any) => x.revenueSource === 'client_billing').id;
    const other = (await json(owner.post('/companies', { name: 'Rival', status: 'active' }))).id;
    const project = async (key: string, of: string) => (await json(owner.post('/projects', { name: key, key, projectTypeId, companyId: of }))).id;
    const [ours, theirs] = [await project('OURS', companyId), await project('RIV', other)];
    expect((await owner.post('/quotes', { companyId, projectId: theirs, issueDate: '2026-12-01' })).status).toBe(422);
    const q = await newQuote({ projectId: ours }, true);
    expect((await owner.patch(`/quotes/${q.id}`, { projectId: theirs })).status).toBe(422);
    await getDb().db.update(schema.projects).set({ companyId: other }).where(eq(schema.projects.id, ours));
    const { id } = await json(owner.post(`/quotes/${q.id}/convert`));
    expect((await json(owner.get(`/invoices/${id}`))).projectId).toBeNull();
  });

  it('each step asks for its own permission', async () => {
    const reader = await userWith(['finance.read']);
    const writer = await userWith(['finance.read', 'finance.write']);
    const q = await newQuote();
    expect((await reader.get(`/quotes/${q.id}`)).status).toBe(200);
    expect((await reader.patch(`/quotes/${q.id}`, { notes: 'x' })).status).toBe(403);
    expect((await writer.get(`/quotes/${q.id}/send-preview`)).status).toBe(403);
    expect((await writer.post(`/quotes/${q.id}/mark-sent`)).status).toBe(403);
    expect((await reader.post(`/quotes/${q.id}/convert`)).status).toBe(403);
    expect((await writer.del(`/quotes/${q.id}`)).status).toBe(403);
    expect((await owner.del(`/quotes/${q.id}`)).status).toBe(200);
    expect((await owner.get(`/quotes/${q.id}`)).status).toBe(404);
  });

  it('the list names the client and finds a quote by its number', async () => {
    const q = await newQuote();
    const { data } = await json(owner.get(`/quotes?q=${encodeURIComponent(q.number)}`));
    expect(data.map((r: any) => [r.id, r.companyName])).toEqual([[q.id, 'Acme']]);
    expect((await owner.get(`/quotes/${ulid()}`)).status).toBe(404);
  });
});
