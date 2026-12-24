/**
 * Accepting a quote online with an emailed code (PRD §11.2): who can get one,
 * what it is good for, that it works once, and that the page never names an
 * address in full.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { getDb, schema, eq, and, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, reqAs, json, setTestSmtp, userWith } from './helpers';
import { invalidateRuntimeConfig } from '../lib/runtime-config';
import { renderQuotePdf } from '../domains/finance/pdf';
import { pruneDecisionCodes } from '../domains/finance/decision-codes';

interface Mail { to: string; from: string; subject: string; text: string; html: string }
const sendMail = vi.fn(async (_msg: Mail): Promise<unknown> => ({ messageId: '<fake@ordi.test>' }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail, verify: async () => true }) },
}));

vi.mock('../domains/finance/pdf', async (original) => {
  const pdf = await original<typeof import('../domains/finance/pdf')>();
  return { ...pdf, renderQuotePdf: vi.fn(pdf.renderQuotePdf) };
});

let owner: ReturnType<typeof reqAs>;
const anyone = reqAs('');
const db = () => getDb().db;

async function newCompany(billingEmail: string | null, contacts: string[] = []): Promise<string> {
  const { id } = await json(owner.post('/companies', { name: 'Lumen Studio', status: 'active', billingEmail }));
  for (const [i, email] of contacts.entries()) await owner.post('/contacts', { companyId: id, firstName: `C${i}`, email });
  return id;
}
/** Every test has its own client address: the limit per address is over all quotes. */
const fresh = () => `anna.${ulid().toLowerCase()}@lumen.test`;

async function sentQuote(over: Record<string, unknown> = {}): Promise<any> {
  const companyId = over.companyId ?? await newCompany(fresh());
  const { id } = await json(owner.post('/quotes', {
    companyId, issueDate: '2026-12-01', currency: 'EUR', language: 'en', items: [{ description: 'Website', quantity: 1, unitPrice: 11500 }], ...over,
  }));
  expect((await owner.post(`/quotes/${id}/mark-sent`)).status).toBe(200);
  return read(id);
}
const read = (id: string) => json(owner.get(`/quotes/${id}`));
const open = (q: any) => json(anyone.get(`/q/${q.publicToken}`));
const ask = async (q: any, over: Record<string, unknown> = {}) => {
  const { quote, acceptance } = await open(q);
  return anyone.post(`/q/${q.publicToken}/code`, { address: acceptance.addresses[0]?.id, version: quote.version, ...over });
};
const lastCode = () => /^\d{6}/.exec(sendMail.mock.calls.at(-1)![0].subject)![0];
const accept = async (q: any, code?: string, version?: number) => anyone.post(`/q/${q.publicToken}/decision`, { decision: 'accept', code, version: version ?? (await open(q)).quote.version });
const refusal = async (res: Response) => (await json(res)).error.details;
/** Any six digits but these. */
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const code = async (q: any) => { expect((await ask(q)).status).toBe(200); return lastCode(); };

beforeAll(async () => {
  await resetDb();
  owner = reqAs((await seedRolesAndUsers()).owner!.cookie);
});
beforeEach(async () => {
  sendMail.mockReset();
  sendMail.mockResolvedValue({ messageId: '<fake@ordi.test>' });
  // Requests here have no IP, so they are all one requester.
  await db().delete(schema.decisionCodes);
  await setTestSmtp(true);
});
afterAll(async () => { await setTestSmtp(false); });

describe('the code', () => {
  it('goes out in the quote\'s language and accepts the quote, and the team sees how', async () => {
    const email = fresh();
    const q = await sentQuote({ companyId: await newCompany(email), language: 'uk' });
    expect(q.acceptsBy).toBe('code');
    const sent = await code(q);
    const mail = sendMail.mock.calls[0]![0];
    expect(mail.to).toBe(email);
    expect(mail.subject).toBe(`${sent} – код, щоб прийняти пропозицію ${q.number}`);
    expect(mail.text.replace(/\u00a0/g, ' ')).toContain(`${q.number} на суму 11 500,00 EUR`);
    // Only the email has it.
    const [row] = await db().select().from(schema.decisionCodes).where(eq(schema.decisionCodes.quoteId, q.id));
    expect(JSON.stringify(row)).not.toContain(sent);

    const { version } = (await open(q)).quote;
    // Typed or pasted with a space.
    expect((await accept(q, ` ${sent.slice(0, 3)} ${sent.slice(3)} `)).status).toBe(200);
    expect(await read(q.id)).toMatchObject({ status: 'accepted', acceptedHow: 'code', acceptedEmail: email, acceptedVersion: version, acceptedBy: null, acceptsBy: null });
  });

  it('is asked for: without it, or with a wrong one, nothing is accepted', async () => {
    const q = await sentQuote();
    expect(await refusal(await accept(q))).toEqual({ code: 'code_required' });
    expect(await refusal(await accept(q, '123456'))).toEqual({ code: 'code_expired' });
    const right = await code(q);
    expect(await refusal(await accept(q, wrong(right)))).toEqual({ code: 'code_wrong', triesLeft: 4 });
    expect((await read(q.id)).status).toBe('viewed');
    expect((await accept(q, right)).status).toBe(200);
  });

  it('dies after five tries, and the right one no longer helps', async () => {
    const q = await sentQuote();
    const right = await code(q);
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push(await refusal(await accept(q, wrong(right))));
    expect(answers.map((a) => a.triesLeft)).toEqual([4, 3, 2, 1, undefined]);
    expect(answers[4].code).toBe('code_expired');
    expect(await refusal(await accept(q, right))).toEqual({ code: 'code_expired' });
    // A new one starts over.
    expect((await accept(q, await code(q))).status).toBe(200);
  });

  it('five tries at once are five tries', async () => {
    const q = await sentQuote();
    const right = await code(q);
    const { version } = (await open(q)).quote;
    await Promise.all(Array.from({ length: 12 }, () => accept(q, wrong(right), version)));
    const [row] = await db().select().from(schema.decisionCodes).where(eq(schema.decisionCodes.quoteId, q.id));
    expect(row!.tries).toBe(5);
    expect(await refusal(await accept(q, right))).toEqual({ code: 'code_expired' });
  });

  it('lives ten minutes', async () => {
    const q = await sentQuote();
    const right = await code(q);
    const [row] = await db().select().from(schema.decisionCodes).where(eq(schema.decisionCodes.quoteId, q.id));
    expect(Math.round((row!.expiresAt.getTime() - Date.now()) / 60_000)).toBe(10);
    await db().update(schema.decisionCodes).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.decisionCodes.id, row!.id));
    expect(await refusal(await accept(q, right))).toEqual({ code: 'code_expired' });
  });

  it('is for one quote', async () => {
    const companyId = await newCompany(fresh());
    const [a, b] = [await sentQuote({ companyId }), await sentQuote({ companyId })];
    const forA = await code(a);
    expect(await refusal(await accept(b, forA))).toEqual({ code: 'code_expired' });
    const forB = await code(b);
    if (forA !== forB) expect((await refusal(await accept(b, forA))).code).toBe('code_wrong');
    expect((await accept(a, forA)).status).toBe(200);
    expect((await read(b.id)).status).toBe('viewed');
  });

  it('is for the version the client read', async () => {
    const q = await sentQuote();
    const { version } = (await open(q)).quote;
    const old = await code(q);
    await owner.patch(`/quotes/${q.id}`, { terms: 'All up front' });
    // From the page as it was, and after reading the new text: neither.
    expect(await refusal(await accept(q, old, version))).toEqual({ code: 'quote_changed' });
    expect(await refusal(await accept(q, old))).toEqual({ code: 'code_expired' });
    expect(await refusal(await ask(q, { version }))).toEqual({ code: 'quote_changed' });
    expect((await accept(q, await code(q))).status).toBe(200);
  });

  it('is replaced by the next one', async () => {
    const q = await sentQuote();
    const first = await code(q);
    const second = await code(q);
    if (first !== second) expect((await refusal(await accept(q, first))).code).toBe('code_wrong');
    expect((await accept(q, second)).status).toBe(200);
  });

  it('works once, also for two requests at the same moment', async () => {
    const q = await sentQuote();
    const right = await code(q);
    const { version } = (await open(q)).quote;
    const answers = await Promise.all([1, 2, 3].map(() => accept(q, right, version)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 422, 422]);
    const events = await db().select().from(schema.events).where(eq(schema.events.aggregateId, q.id));
    expect(events.filter((e) => e.type === 'quote.accepted')).toHaveLength(1);
    // Used, it opens nothing even if the quote were open again.
    await db().update(schema.quotes).set({ status: 'viewed' }).where(eq(schema.quotes.id, q.id));
    await db().update(schema.decisionCodes).set({ quoteVersion: sql`(select version from quotes where id = ${q.id})` });
    expect(await refusal(await accept(q, right))).toEqual({ code: 'code_expired' });
  });

  it('that could not be sent is said so, without the server\'s words', async () => {
    const email = fresh();
    const q = await sentQuote({ companyId: await newCompany(email) });
    sendMail.mockRejectedValueOnce(new Error(`550 no such user <${email}>`));
    const res = await ask(q);
    const body = await res.text();
    expect(res.status).toBe(422);
    expect(JSON.parse(body).error.details).toEqual({ code: 'code_not_sent' });
    expect(body).not.toContain('@');
    // Nobody got it, so it accepts nothing.
    expect(await refusal(await accept(q, lastCode()))).toEqual({ code: 'code_expired' });
  });

  it('that could not be sent leaves the one before it working, and counts for the limit', async () => {
    const q = await sentQuote();
    const first = await code(q);
    sendMail.mockRejectedValueOnce(new Error('timeout'));
    expect(await refusal(await ask(q))).toEqual({ code: 'code_not_sent' });
    const unsent = lastCode();
    if (unsent !== first) expect((await refusal(await accept(q, unsent))).code).toBe('code_wrong');
    sendMail.mockRejectedValue(new Error('timeout'));
    for (let i = 0; i < 3; i++) expect((await ask(q)).status).toBe(422);
    expect((await ask(q)).status).toBe(429);
    expect((await accept(q, first)).status).toBe(200);
  });

  it('two sent at the same moment leave one that works', async () => {
    const q = await sentQuote();
    expect((await Promise.all([ask(q), ask(q)])).map((r) => r.status)).toEqual([200, 200]);
    const rows = await db().select().from(schema.decisionCodes).where(eq(schema.decisionCodes.quoteId, q.id));
    expect(rows.filter((r) => r.expiresAt > new Date())).toHaveLength(1);
  });
});

describe('the addresses', () => {
  it('are masked everywhere: where it was sent first, then billing and contacts, each once', async () => {
    const [cfo, billing] = [fresh(), fresh()];
    const companyId = await newCompany(billing, ['Olena.Koval@lumen.test', 'a@lumen.test', cfo.toUpperCase()]);
    const q = await sentQuote({ companyId });
    expect((await owner.post(`/quotes/${q.id}/send`, { to: cfo })).status).toBe(200);

    const page = await anyone.get(`/q/${q.publicToken}`);
    const text = await page.clone().text();
    // The short one with its quotation mark: "a***a@lumen.test" ends in the same letters.
    for (const email of [cfo, billing, 'olena.koval', '"a@lumen.test']) expect(text.toLowerCase()).not.toContain(email.toLowerCase());
    const { acceptance, quote } = await page.json() as any;
    // Two that would look the same show their last letter too.
    expect(acceptance.addresses.map((a: any) => a.masked)).toEqual([...[cfo, billing].map((e) => `a***${e.split('@')[0]!.at(-1)}@lumen.test`), 'o***@lumen.test', '***@lumen.test']);

    const answers = [await ask(q), await ask(q, { address: cfo }), await accept(q, '000000'), await ask(q, { version: quote.version - 1 })];
    for (const res of answers) expect(await res.text()).not.toMatch(/@/);
    expect(sendMail.mock.calls.at(-1)![0].to).toBe(cfo);
  });

  it('are not in the PDF behind the public link; the team\'s and the emailed one name the billing email', async () => {
    const email = fresh();
    const q = await sentQuote({ companyId: await newCompany(email) });
    const drawn = () => JSON.stringify(vi.mocked(renderQuotePdf).mock.lastCall);
    expect((await anyone.get(`/q/${q.publicToken}/pdf`)).status).toBe(200);
    expect(drawn()).toContain(q.number);
    expect(drawn()).not.toContain(email);
    expect((await owner.get(`/quotes/${q.id}/pdf`)).status).toBe(200);
    expect(drawn()).toContain(email);
    vi.mocked(renderQuotePdf).mockClear();
    expect((await owner.post(`/quotes/${q.id}/send`, {})).status).toBe(200);
    expect(drawn()).toContain(email);
  });

  it('take an id of this quote only', async () => {
    const companyId = await newCompany(fresh());
    const [a, b] = [await sentQuote({ companyId }), await sentQuote({ companyId })];
    const other = (await open(b)).acceptance.addresses[0].id;
    expect(other).not.toBe((await open(a)).acceptance.addresses[0].id);
    const refused = await ask(a, { address: other });
    expect(refused.status).toBe(400);
    expect(await refusal(refused)).toEqual({ code: 'unknown_address' });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('a client with none cannot accept, and the team is told why; one that is added helps', async () => {
    const companyId = await newCompany(null);
    const q = await sentQuote({ companyId });
    expect(q.acceptsBy).toBe('no_address');
    expect((await open(q)).acceptance).toEqual({ code: true, addresses: [] });
    expect((await ask(q, { address: 'x' })).status).toBe(400);
    expect((await accept(q)).status).toBe(422);
    await owner.post('/contacts', { companyId, firstName: 'Anna', email: fresh() });
    expect((await accept(q, await code(q))).status).toBe(200);
  });
});

describe('how many codes', () => {
  /** Codes sent before, `minutes` ago. */
  const sentBefore = (n: number, minutes: number, over: { quoteId: string; email?: string; requesterKey?: string }) => db().insert(schema.decisionCodes).values(
    Array.from({ length: n }, () => ({
      id: ulid(), quoteVersion: 1, email: 'x@else.test', codeHash: 'x', requesterKey: 'x',
      expiresAt: new Date(), createdAt: new Date(Date.now() - minutes * 60_000), ...over,
    })),
  );

  it('five an hour and fifteen a day for one quote', async () => {
    const q = await sentQuote();
    for (let i = 0; i < 5; i++) expect((await ask(q)).status).toBe(200);
    expect((await ask(q)).status).toBe(429);
    expect(sendMail).toHaveBeenCalledTimes(5);
    // The last one that went out still works.
    expect((await accept(q, lastCode())).status).toBe(200);

    const other = await sentQuote();
    await sentBefore(15, 120, { quoteId: other.id });
    expect((await ask(other)).status).toBe(429);
    await db().update(schema.decisionCodes).set({ createdAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(schema.decisionCodes.quoteId, other.id));
    expect((await ask(other)).status).toBe(200);
  });

  it('ten an hour to one address over all quotes, twenty for one requester; all three answer the same', async () => {
    const email = fresh();
    const companyId = await newCompany(email);
    const [q, elsewhere, third] = [await sentQuote({ companyId }), await sentQuote(), await sentQuote()];
    await sentBefore(10, 5, { quoteId: elsewhere.id, email });
    const byAddress = await ask(q);
    await db().delete(schema.decisionCodes);
    expect((await ask(third)).status).toBe(200);
    const [mine] = await db().select().from(schema.decisionCodes);
    await sentBefore(19, 5, { quoteId: elsewhere.id, requesterKey: mine!.requesterKey });
    const byRequester = await ask(q);
    expect([byAddress.status, byRequester.status]).toEqual([429, 429]);
    expect(await json(byAddress)).toEqual(await json(byRequester));
  });

  it('old rows go away', async () => {
    const q = await sentQuote();
    await sentBefore(2, 31 * 24 * 60, { quoteId: q.id });
    await sentBefore(1, 60, { quoteId: q.id });
    await pruneDecisionCodes();
    expect(await db().select().from(schema.decisionCodes)).toHaveLength(1);
  });
});

describe('without a code', () => {
  it('declining needs none and leaves none', async () => {
    const q = await sentQuote();
    const { version } = (await open(q)).quote;
    const res = await anyone.post(`/q/${q.publicToken}/decision`, { decision: 'decline', comment: 'Too much', version });
    expect(res.status).toBe(200);
    expect(await read(q.id)).toMatchObject({ status: 'declined', declineComment: 'Too much', acceptedEmail: null, acceptedHow: null, acceptedVersion: null });
    // Decided: no more codes either.
    expect(await refusal(await anyone.post(`/q/${q.publicToken}/code`, { address: 'x', version }))).toEqual({ code: 'quote_closed' });
  });

  it('with no mail server the link decides, and the quote says so', async () => {
    await setTestSmtp(false);
    const q = await sentQuote();
    expect(q.acceptsBy).toBe('link');
    const { acceptance, quote } = await open(q);
    expect(acceptance).toEqual({ code: false, addresses: [] });
    expect(await refusal(await anyone.post(`/q/${q.publicToken}/code`, { address: 'x', version: quote.version }))).toEqual({ code: 'code_not_needed' });
    expect((await accept(q)).status).toBe(200);
    expect(await read(q.id)).toMatchObject({ status: 'accepted', acceptedHow: 'link', acceptedEmail: null, acceptedVersion: quote.version });
  });

  it('a teammate who records it is named', async () => {
    const q = await sentQuote();
    expect((await owner.post(`/quotes/${q.id}/convert`)).status).toBe(201);
    const after = await read(q.id);
    expect(after).toMatchObject({ status: 'accepted', acceptedHow: 'team', acceptedEmail: null, acceptedVersion: null });
    expect(after.acceptedByName).toBeTruthy();
  });

  it('a draft gives no code', async () => {
    const { id } = await json(owner.post('/quotes', { companyId: await newCompany(fresh()), issueDate: '2026-12-01' }));
    const q = await read(id);
    expect(q.acceptsBy).toBeNull();
    expect((await anyone.post(`/q/${q.publicToken}/code`, { address: 'x', version: q.version })).status).toBe(404);
  });
});

describe('the team records that the client agreed', () => {
  it('under the teammate\'s name, with how they agreed, and once', async () => {
    const q = await sentQuote();
    await code(q);
    const res = await owner.post(`/quotes/${q.id}/mark-accepted`, { note: '  by phone ' });
    expect(res.status).toBe(200);
    const after = await json(res);
    expect(after).toMatchObject({ status: 'accepted', acceptedHow: 'team', acceptedNote: 'by phone', acceptedEmail: null, acceptedVersion: null, invoice: null, lastCode: null });
    expect([after.acceptedBy, after.acceptedByName, after.acceptedAt].every(Boolean)).toBe(true);
    const events = await db().select().from(schema.events).where(eq(schema.events.aggregateId, q.id));
    expect(events.filter((e) => e.type === 'quote.accepted')).toHaveLength(1);
    // The client's own code comes too late, and the note stays between the team.
    expect((await accept(q, lastCode())).status).toBe(422);
    expect(JSON.stringify(await open(q))).not.toContain('by phone');
    // Converting it later does not accept it again.
    expect((await owner.post(`/quotes/${q.id}/convert`)).status).toBe(201);
    expect(await read(q.id)).toMatchObject({ acceptedHow: 'team', acceptedNote: 'by phone', acceptedAt: after.acceptedAt });
  });

  it('never over an answer, and not for a draft or an expired quote', async () => {
    const answered = await sentQuote();
    expect((await accept(answered, await code(answered))).status).toBe(200);
    const [declined, expired] = [await sentQuote(), await sentQuote()];
    await db().update(schema.quotes).set({ status: 'declined' }).where(eq(schema.quotes.id, declined.id));
    await db().update(schema.quotes).set({ status: 'expired' }).where(eq(schema.quotes.id, expired.id));
    const draft = await json(owner.post('/quotes', { companyId: answered.companyId, issueDate: '2026-12-01' }));
    for (const { id } of [answered, declined, expired, draft]) expect((await owner.post(`/quotes/${id}/mark-accepted`, {})).status).toBe(422);
    expect(await read(answered.id)).toMatchObject({ acceptedHow: 'code', acceptedBy: null });
  });

  it('takes the permission that converting takes', async () => {
    const q = await sentQuote();
    expect((await (await userWith(['finance.read', 'finance.send'])).post(`/quotes/${q.id}/mark-accepted`)).status).toBe(403);
    expect((await (await userWith(['finance.read', 'finance.write'])).post(`/quotes/${q.id}/mark-accepted`)).status).toBe(200);
  });
});

describe('the team sees why a client is stuck', () => {
  it('the last code: sent, entered wrong, failed; nothing once the quote is closed', async () => {
    const email = fresh();
    const q = await sentQuote({ companyId: await newCompany(email) });
    expect(q.lastCode).toBeNull();
    const right = await code(q);
    expect((await read(q.id)).lastCode).toMatchObject({ email, sent: true, wrongTries: 0 });
    await accept(q, wrong(right));
    expect((await read(q.id)).lastCode).toMatchObject({ sent: true, wrongTries: 1 });
    sendMail.mockRejectedValueOnce(new Error('timeout'));
    await ask(q);
    expect((await read(q.id)).lastCode).toMatchObject({ email, sent: false });
    expect((await accept(q, right)).status).toBe(200);
    expect((await read(q.id)).lastCode).toBeNull();
  });
});

describe('where the client can ask', () => {
  const senders = (list: Record<string, unknown>[], role = list[0]!.id) => db().update(schema.workspaceSettings).set({
    integrations: { mailSenders: list.map((s) => ({ host: 'smtp.test.local', port: 587, secure: false, ...s })), mailRoles: { system: role, invoices: role } },
  }).where(eq(schema.workspaceSettings.id, 'workspace')).then(() => invalidateRuntimeConfig());
  const legal = (email: string | null) => db().update(schema.workspaceSettings).set({ legalDetails: email ? { email } : {} }).where(eq(schema.workspaceSettings.id, 'workspace'));
  const contact = async (q: any) => (await open(q)).questionsTo;
  afterAll(() => legal(null));

  it('where a reply to the quote goes, else the workspace\'s own email, else nowhere', async () => {
    await legal(null);
    const q = await sentQuote();
    // Never emailed: the client has no address of ours but the one on the quote.
    expect(await contact(q)).toBeNull();
    await legal('hello@studio.test');
    expect(await contact(q)).toBe('hello@studio.test');

    await senders([{ id: 'a', name: 'Billing', from: 'Studio <billing@studio.test>', replyTo: 'anna@studio.test' }]);
    expect((await owner.post(`/quotes/${q.id}/send`, {})).status).toBe(200);
    expect(await contact(q)).toBe('anna@studio.test');
    // Other addresses set since are not in the client's inbox.
    await senders([{ id: 'a', name: 'Billing', from: 'Studio <new@studio.test>', replyTo: 'secret@studio.test' }]);
    expect(await contact(q)).toBe('billing@studio.test');
    await senders([{ id: 'b', name: 'Other', from: 'Other <other@studio.test>' }]);
    expect(await contact(q)).toBe('billing@studio.test');

    // Nobody reads a no-reply address.
    await senders([{ id: 'c', name: 'Robot', from: 'Studio <no-reply@studio.test>' }]);
    await owner.post(`/quotes/${q.id}/send`, {});
    expect(await contact(q)).toBe('hello@studio.test');
    await anyone.post(`/q/${q.publicToken}/decision`, { decision: 'decline', version: (await open(q)).quote.version });
    expect(await contact(q)).toBeNull();
  });
});

describe('quotes from before codes', () => {
  /** As versions before left it: sent or viewed, with what they logged about the send, if anything. */
  async function oldQuote(status: string, sentDiff?: unknown): Promise<any> {
    const q = await sentQuote();
    await db().delete(schema.activityLog).where(and(eq(schema.activityLog.entityType, 'quote'), eq(schema.activityLog.entityId, q.id)));
    if (sentDiff !== undefined) await db().insert(schema.activityLog).values({ id: ulid(), entityType: 'quote', entityId: q.id, action: 'sent', diff: sentDiff as any, actorType: 'user' });
    await db().update(schema.quotes).set({ status }).where(eq(schema.quotes.id, q.id));
    return read(q.id);
  }
  const SHAPES: [string, unknown][] = [
    ['nothing logged', undefined], ['an empty record', {}], ['only the status', { status: { from: 'draft', to: 'sent' } }], ['no sender', { to: { from: null, to: 'old@lumen.test' } }],
  ];

  it.each(SHAPES)('accepted with a code, and by the team: %s', async (_name, diff) => {
    for (const status of ['sent', 'viewed']) {
      const q = await oldQuote(status, diff);
      expect(q).toMatchObject({ status, acceptsBy: 'code', acceptedHow: null, lastCode: null });
      expect((await accept(q, await code(q))).status).toBe(200);
      expect(await read(q.id)).toMatchObject({ acceptedHow: 'code' });
      const other = await oldQuote(status, diff);
      expect((await owner.post(`/quotes/${other.id}/mark-accepted`)).status).toBe(200);
      expect(await read(other.id)).toMatchObject({ acceptedHow: 'team' });
    }
  });

  it('one accepted then claims no code, nor a link when nothing says so', async () => {
    const accepted = { status: 'accepted', acceptedAt: new Date() };
    const unlogged = await oldQuote('viewed');
    await db().update(schema.quotes).set(accepted).where(eq(schema.quotes.id, unlogged.id));
    expect(await read(unlogged.id)).toMatchObject({ status: 'accepted', acceptedHow: null, acceptedEmail: null });
    const online = await oldQuote('viewed');
    await db().update(schema.quotes).set(accepted).where(eq(schema.quotes.id, online.id));
    await db().insert(schema.activityLog).values({ id: ulid(), entityType: 'quote', entityId: online.id, action: 'accepted', diff: { status: { from: 'viewed', to: 'accepted' } }, actorType: 'system' });
    expect(await read(online.id)).toMatchObject({ acceptedHow: 'link', acceptedEmail: null });
  });

  it('a page opened before the upgrade is refused, and works after a reload', async () => {
    const q = await oldQuote('viewed');
    const before = (await open(q)).quote.version;
    const old = await anyone.post(`/q/${q.publicToken}/decision`, { decision: 'accept', version: before });
    expect([old.status, await refusal(old)]).toEqual([422, { code: 'code_required' }]);
    expect((await read(q.id)).status).toBe('viewed');
    expect((await accept(q, await code(q))).status).toBe(200);
  });
});
