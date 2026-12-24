/**
 * Putting an invoice right after the fact: a payment corrected or removed, a
 * copy, a project or category changed. Each leaves the settlement state, the
 * ledger and the profit figures telling the same story, and keeps what was
 * booked before in the journal.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { getDb, schema, eq, and, sql } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json, userWith } from './helpers';
import { holdPark, parkOn, resetInFlight, start, unpark, waitUntilBlocked } from './race-helpers';
import { seedChartOfAccounts } from '../seed-baseline';

let owner: ReturnType<typeof reqAs>;
let companyId: string;
let otherCompanyId: string;
let types: { id: string; revenueSource: string }[];
let keys = 0;

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  types = (await json(owner.get('/project-types'))).data;
  companyId = (await json(owner.post('/companies', { name: 'Fixit Ltd', status: 'active' }))).id;
  otherCompanyId = (await json(owner.post('/companies', { name: 'Other Ltd', status: 'active' }))).id;
});

const today = () => new Date().toISOString().slice(0, 10);
const plus = (days: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

async function draft(unitPrice: number, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await owner.post('/invoices', {
    companyId, issueDate: '2026-10-01', dueDate: '2026-10-31', items: [{ description: 'Work', quantity: 1, unitPrice }], ...extra,
  });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}
async function issued(unitPrice: number, extra: Record<string, unknown> = {}): Promise<string> {
  const id = await draft(unitPrice, extra);
  expect((await owner.post(`/invoices/${id}/mark-sent`)).status).toBe(200);
  return id;
}
const get = (id: string) => json(owner.get(`/invoices/${id}`));
async function pay(id: string, amount: number, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await owner.post(`/invoices/${id}/payments`, { amount, currency: 'USD', date: '2026-10-05', ...extra });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}
async function credit(id: string, amount: number): Promise<string> {
  const res = await owner.post(`/invoices/${id}/credit-notes`, { amount, reason: 'Agreed discount', date: '2026-10-06' });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}
async function project(extra: Record<string, unknown> = {}): Promise<string> {
  const key = `C${String.fromCharCode(65 + Math.floor(keys / 26))}${String.fromCharCode(65 + (keys++ % 26))}`;
  const res = await json(owner.post('/projects', { name: `Work ${key}`, key, projectTypeId: types.find((x) => x.revenueSource === 'client_billing')!.id, companyId, ...extra }));
  expect(res.id).toBeTruthy();
  return res.id;
}
const account = async (name: string, type = 'revenue') => (await json(owner.post('/ledger/accounts', { name, type }))).id as string;

/** Every entry of an account that names the invoice, reversals included: Σ debit − Σ credit per currency. */
async function ledgerOf(id: string, code: string): Promise<Record<string, number>> {
  const { number } = await getDb().db.select({ number: schema.invoices.number }).from(schema.invoices).where(eq(schema.invoices.id, id)).then((r) => r[0]!);
  const rows = await getDb().db.execute(sql`
    select p.currency, sum(case when p.direction = 'debit' then p.amount else -p.amount end) as net
    from ledger_postings p join accounts a on a.id = p.account_id join ledger_transactions t on t.id = p.transaction_id
    where t.description ilike ${`%invoice ${number}%`} and (a.code = ${code} or a.id = ${code}) group by p.currency`) as unknown as { currency: string; net: string }[];
  return Object.fromEntries(rows.filter((r) => Number(r.net) !== 0).map((r) => [r.currency, Number(r.net)]));
}
const entriesOf = (sourceId: string) => getDb().db.select().from(schema.ledgerTransactions).where(eq(schema.ledgerTransactions.sourceId, sourceId));
const eventsOf = async (id: string, type: string) => (await getDb().db.select({ payload: schema.events.payload }).from(schema.events)
  .where(and(eq(schema.events.aggregateId, id), eq(schema.events.type, type)))).map((e) => e.payload as Record<string, unknown>);

describe('correcting a payment', () => {
  it('settles the invoice and the ledger again, and keeps the first entry in the journal', async () => {
    const id = await issued(100);
    const paymentId = await pay(id, 100);
    expect((await get(id)).status).toBe('paid');

    const res = await owner.patch(`/payments/${paymentId}`, { amount: 40, date: '2026-10-07', method: 'cash', notes: 'Half in advance' });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ amount: '40.00', date: '2026-10-07', method: 'cash', notes: 'Half in advance' });

    const inv = await get(id);
    expect(inv.status).toBe('partially_paid');
    expect(Number(inv.amountPaid)).toBe(40);
    expect(await ledgerOf(id, '1000')).toEqual({ USD: 40 });
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 60 });
    const entries = await entriesOf(paymentId);
    expect(entries.map((e) => [e.status, e.date]).sort()).toEqual([['posted', '2026-10-07'], ['void', '2026-10-05']]);
    expect(await entriesOf(entries.find((e) => e.status === 'void')!.id)).toHaveLength(1);
    expect(await eventsOf(id, 'invoice.updated')).toEqual([expect.objectContaining({ change: 'payment_updated' })]);
  });

  it('a note or a method changes nothing in the ledger', async () => {
    const id = await issued(100);
    const paymentId = await pay(id, 50);
    expect((await owner.patch(`/payments/${paymentId}`, { method: 'card', notes: 'By card' })).status).toBe(200);
    expect(await entriesOf(paymentId)).toHaveLength(1);
    expect((await get(id)).payments[0]).toMatchObject({ method: 'card', notes: 'By card', amount: '50.00' });
  });

  it('never goes past the total, counting the other payments and credit notes', async () => {
    const id = await issued(100);
    const first = await pay(id, 30);
    await pay(id, 20);
    await credit(id, 10);
    expect((await owner.patch(`/payments/${first}`, { amount: 70.01 })).status).toBe(422);
    expect(Number((await get(id)).amountPaid)).toBe(50);
    expect((await owner.patch(`/payments/${first}`, { amount: 70 })).status).toBe(200);
    expect((await get(id)).status).toBe('paid');
    // Corrected into full, the invoice is announced as paid; again, it is not.
    expect(await eventsOf(id, 'invoice.paid')).toHaveLength(1);
    await owner.patch(`/payments/${first}`, { date: '2026-10-09' });
    expect(await eventsOf(id, 'invoice.paid')).toHaveLength(1);
  });

  it('knows only the currencies recording one knows, and converts at the invoice’s rate', async () => {
    const id = await issued(100, { paymentCurrency: 'UAH', exchangeRate: 40 });
    const paymentId = await pay(id, 4000, { currency: 'UAH' });
    expect((await owner.patch(`/payments/${paymentId}`, { amount: 100, currency: 'EUR' })).status).toBe(400);
    expect((await owner.patch(`/payments/${paymentId}`, { currency: 'UAH' })).status).toBe(400);
    expect((await owner.patch(`/payments/${paymentId}`, { amount: 2000, currency: 'UAH' })).status).toBe(200);
    expect((await get(id)).payments[0]).toMatchObject({ amount: '50.00', receivedAmount: '2000.00', receivedCurrency: 'UAH' });
    expect(await ledgerOf(id, '1000')).toEqual({ UAH: 2000 });
    expect(await ledgerOf(id, '3900')).toEqual({ USD: 50, UAH: -2000 });

    // What arrived is corrected on its own; what it settles stays.
    expect((await owner.patch(`/payments/${paymentId}`, { received: { amount: 2100, currency: 'UAH' } })).status).toBe(200);
    expect((await get(id)).payments[0]).toMatchObject({ amount: '50.00', receivedAmount: '2100.00' });
    // It came in the invoice's own currency after all.
    expect((await owner.patch(`/payments/${paymentId}`, { received: null })).status).toBe(200);
    expect((await get(id)).payments[0]).toMatchObject({ amount: '50.00', receivedAmount: null, receivedCurrency: null });
    expect(await ledgerOf(id, '1000')).toEqual({ USD: 50 });
    expect(await ledgerOf(id, '3900')).toEqual({});
  });

  it('a payment stays correctable after the invoice moved to another payment currency', async () => {
    const id = await issued(100, { paymentCurrency: 'UAH', exchangeRate: 40 });
    const paymentId = await pay(id, 2000, { currency: 'UAH' });
    expect((await owner.patch(`/invoices/${id}`, { paymentCurrency: 'EUR', exchangeRate: 0.9 })).status).toBe(200);
    expect((await owner.patch(`/payments/${paymentId}`, { amount: 45 })).status).toBe(200);
    expect((await get(id)).payments[0]).toMatchObject({ amount: '45.00', receivedAmount: '2000.00', receivedCurrency: 'UAH' });
  });

  it('is for issued invoices, real dates and those who record payments', async () => {
    const id = await issued(100);
    const paymentId = await pay(id, 40);
    expect((await owner.patch(`/payments/${paymentId}`, { date: 'soon' })).status).toBe(400);
    expect((await owner.patch(`/payments/${paymentId}`, { amount: 0.001 })).status).toBe(400);
    expect((await owner.patch('/payments/nope', { amount: 1 })).status).toBe(404);
    const writer = await userWith(['finance.read', 'finance.write']);
    expect((await writer.patch(`/payments/${paymentId}`, { amount: 1 })).status).toBe(403);
    await owner.post(`/invoices/${id}/cancel`);
    expect((await owner.patch(`/payments/${paymentId}`, { amount: 1 })).status).toBe(422);
  });
});

describe('two corrections at once', () => {
  afterEach(async () => { await unpark('invoices'); resetInFlight(); });

  /** `first` is held after it changed the payment and before it commits; `second` waits for the invoice. */
  async function race(id: string, first: () => Promise<Response> | Response, second: () => Promise<Response> | Response) {
    await parkOn('invoices', `NEW.id = '${id}'`);
    const park = await holdPark();
    const a = start(first());
    await waitUntilBlocked('advisory', '%update "invoices"%');
    const b = start(second());
    await waitUntilBlocked('row', '%invoices%for update%');
    await park.release();
    return Promise.all([a, b]);
  }

  it('one waits for the other, and together they cannot pass the total', async () => {
    const id = await issued(100);
    const [x, y] = [await pay(id, 10), await pay(id, 10)];
    const [a, b] = await race(id, () => owner.patch(`/payments/${x}`, { amount: 80 }), () => owner.patch(`/payments/${y}`, { amount: 80 }));
    expect([a.status, b.status]).toEqual([200, 422]);
    expect(Number((await get(id)).amountPaid)).toBe(90);
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 10 });
  });

  it('a payment removed first is not corrected back into the books', async () => {
    const id = await issued(100);
    const paymentId = await pay(id, 30);
    const [a, b] = await race(id, () => owner.del(`/payments/${paymentId}`), () => owner.patch(`/payments/${paymentId}`, { amount: 60 }));
    expect([a.status, b.status]).toEqual([200, 404]);
    expect(await ledgerOf(id, '1000')).toEqual({});
    expect((await get(id)).status).toBe('sent');
  });

  it('two people removing one credit note take it back once', async () => {
    const id = await issued(100);
    const noteId = await credit(id, 30);
    const [a, b] = await race(id, () => owner.del(`/credit-notes/${noteId}`), () => owner.del(`/credit-notes/${noteId}`));
    expect([a.status, b.status]).toEqual([200, 404]);
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 100 });
  });
});

describe('a copy', () => {
  it('is a draft dated today, due as many days later, with the terms of the original', async () => {
    const vat = (await json(owner.post('/tax-rates', { name: 'VAT', ratePercent: 20 }))).id;
    const [projectId, category] = [await project(), await account('Retainers')];
    const id = await issued(100, {
      projectId, incomeAccountId: category, language: 'uk', currency: 'EUR', notes: 'Thanks', terms: 'Net 30',
      discountType: 'percent', discountValue: 10, paymentCurrency: 'UAH', exchangeRate: 45,
      items: [{ description: 'Work', quantity: 2, unitPrice: 50, taxRateId: vat }],
    });
    await pay(id, 10, { currency: 'EUR' });
    const res = await owner.post(`/invoices/${id}/duplicate`);
    expect(res.status).toBe(201);
    const [source, copy] = [await get(id), await get((await json(res)).id)];
    expect(copy).toMatchObject({
      status: 'draft', issueDate: today(), dueDate: plus(30), projectId, incomeAccountId: category, language: 'uk', currency: 'EUR',
      notes: 'Thanks', terms: 'Net 30', discountType: 'percent', paymentCurrency: 'UAH', total: source.total, amountPaid: '0.00', payments: [],
    });
    expect(copy.items).toEqual([expect.objectContaining({ description: 'Work', taxRateId: vat, source: 'manual' })]);
    expect(copy.number).not.toBe(source.number);
    expect(copy.id).not.toBe(source.id);
    expect(await eventsOf(copy.id, 'invoice.created')).toHaveLength(1);
  });

  it('without a due date has none, and an invoice due before it was dated is due today', async () => {
    const copyOf = async (id: string) => get((await json(owner.post(`/invoices/${id}/duplicate`))).id);
    expect((await copyOf(await draft(10, { dueDate: null }))).dueDate).toBeNull();
    expect((await copyOf(await draft(10, { dueDate: '2026-09-01' }))).dueDate).toBe(today());
  });

  it('leaves out a project and a category that take no more invoices', async () => {
    const [projectId, category] = [await project(), await account('Closed line')];
    const id = await issued(10, { projectId, incomeAccountId: category });
    await owner.del(`/projects/${projectId}`);
    await owner.patch(`/ledger/accounts/${category}`, { archived: true });
    const copy = await get((await json(owner.post(`/invoices/${id}/duplicate`))).id);
    expect(copy).toMatchObject({ projectId: null, incomeAccountId: null });
  });
});

describe('the project of an invoice', () => {
  const profit = async (projectId: string) => (await json(owner.get(`/finance/profitability?scope=project&projectId=${projectId}`))).rows[0].revenue;
  const booked = async (projectId: string) => (await json(owner.get(`/ledger/transactions?projectId=${projectId}&limit=100`))).data
    .filter((t: any) => t.status === 'posted' && t.sourceType !== 'reversal').map((t: any) => t.sourceType).sort();

  it('may change after it is issued, and its entries go with it', async () => {
    const [from, to] = [await project(), await project()];
    const id = await issued(200, { projectId: from });
    const paymentId = await pay(id, 50);
    await credit(id, 20);
    expect(await profit(from)).toBe(180);

    const inv = await get(id);
    expect(inv.project).toMatchObject({ id: from });
    const res = await owner.patch(`/invoices/${id}`, { projectId: to, version: inv.version });
    expect(res.status).toBe(200);
    expect((await json(res)).project).toMatchObject({ id: to });
    expect([await profit(from), await profit(to)]).toEqual([0, 180]);
    expect(await booked(from)).toEqual([]);
    expect(await booked(to)).toEqual(['credit_note', 'invoice', 'payment']);
    // Later corrections stay on the new one, and the balance did not move.
    await owner.del(`/payments/${paymentId}`);
    expect(await booked(to)).toEqual(['credit_note', 'invoice']);
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 180 });

    expect((await owner.patch(`/invoices/${id}`, { projectId: null })).status).toBe(200);
    expect(await booked(to)).toEqual([]);
  });

  it('is the client’s own or one without a client', async () => {
    const [theirs, internal] = [await project({ companyId: otherCompanyId }), await project()];
    await getDb().db.update(schema.projects).set({ companyId: null }).where(eq(schema.projects.id, internal));
    expect((await owner.post('/invoices', { companyId, projectId: theirs, issueDate: '2026-10-01', items: [] })).status).toBe(422);
    const id = await draft(10, { projectId: internal });
    expect((await owner.patch(`/invoices/${id}`, { projectId: theirs })).status).toBe(422);
    // A project that changed hands since does not stop other edits of its invoice.
    await getDb().db.update(schema.projects).set({ companyId: otherCompanyId }).where(eq(schema.projects.id, internal));
    expect((await owner.patch(`/invoices/${id}`, { projectId: internal, notes: 'Still editable' })).status).toBe(200);
  });

  it('is named only to those who can open it', async () => {
    const projectId = await project({ visibility: 'private' });
    const id = await draft(10, { projectId });
    expect((await get(id)).project).toMatchObject({ id: projectId });
    const reader = await userWith(['finance.read']);
    expect((await json(reader.get(`/invoices/${id}`))).project).toBeNull();
  });
});

describe('a project a person cannot open', () => {
  it('is refused like one that does not exist, on a new invoice and on an edit', async () => {
    const [secret, open] = [await project({ visibility: 'private' }), await project()];
    const clerk = await userWith(['finance.read', 'finance.write', 'projects.read']);
    const body = { companyId, issueDate: '2026-10-01', items: [{ description: 'Work', quantity: 1, unitPrice: 10 }] };
    const refused = await clerk.post('/invoices', { ...body, projectId: secret });
    const missing = await clerk.post('/invoices', { ...body, projectId: 'no-such-project' });
    expect([refused.status, missing.status]).toEqual([400, 400]);
    expect((await json(refused)).error.message).toBe((await json(missing)).error.message);
    expect((await clerk.post('/invoices', { ...body, projectId: open })).status).toBe(201);
    const id = await draft(10, { projectId: open });
    expect((await clerk.patch(`/invoices/${id}`, { projectId: secret })).status).toBe(400);
    expect((await get(id)).projectId).toBe(open);
  });

  it('stays on an invoice edited around it, and is left off a copy', async () => {
    const secret = await project({ visibility: 'private' });
    const id = await draft(10, { projectId: secret });
    const clerk = await userWith(['finance.read', 'finance.write', 'projects.read']);
    expect((await clerk.patch(`/invoices/${id}`, { projectId: secret, notes: 'Reworded' })).status).toBe(200);
    expect(await get(id)).toMatchObject({ projectId: secret, notes: 'Reworded' });
    const copy = await clerk.post(`/invoices/${id}/duplicate`);
    expect(copy.status).toBe(201);
    expect((await get((await json(copy)).id)).projectId).toBeNull();
    // Whoever can open it keeps it.
    expect((await get((await json(await owner.post(`/invoices/${id}/duplicate`))).id)).projectId).toBe(secret);
  });
});

it('custom fields of an invoice are changed one by one', async () => {
  const id = await draft(10, { customFields: { po: 'PO-1', region: 'EU' } });
  expect((await owner.patch(`/invoices/${id}`, { customFields: { po: 'PO-2' } })).status).toBe(200);
  expect((await get(id)).customFields).toEqual({ po: 'PO-2', region: 'EU' });
  await owner.patch(`/invoices/${id}`, { customFields: { region: null } });
  expect((await get(id)).customFields).toEqual({ po: 'PO-2', region: null });
});

describe('the category of an invoice', () => {
  it('decides the income account, and what is taken back comes off the same one', async () => {
    const category = await account('Support');
    const id = await issued(100, { incomeAccountId: category });
    expect((await get(id)).incomeAccount).toMatchObject({ id: category, name: 'Support' });
    expect(await ledgerOf(id, category)).toEqual({ USD: -100 });
    const noteId = await credit(id, 30);
    expect(await ledgerOf(id, category)).toEqual({ USD: -70 });
    expect(await ledgerOf(id, '4000')).toEqual({});
    await owner.del(`/credit-notes/${noteId}`);
    expect(await ledgerOf(id, category)).toEqual({ USD: -100 });
    await credit(id, 10);
    await owner.post(`/invoices/${id}/cancel`);
    expect(await ledgerOf(id, category)).toEqual({});
    expect(await ledgerOf(id, '1100')).toEqual({});
  });

  it('is Client billing unless chosen', async () => {
    const id = await issued(100);
    expect((await get(id)).incomeAccount).toMatchObject({ code: '4000' });
    await credit(id, 30);
    expect(await ledgerOf(id, '4000')).toEqual({ USD: -70 });
  });

  it('changes on a draft and is fixed once issued', async () => {
    const [first, second] = [await account('Design'), await account('Development')];
    const id = await draft(100, { incomeAccountId: first });
    expect((await owner.patch(`/invoices/${id}`, { incomeAccountId: second })).status).toBe(200);
    await owner.post(`/invoices/${id}/mark-sent`);
    expect(await ledgerOf(id, second)).toEqual({ USD: -100 });
    expect((await owner.patch(`/invoices/${id}`, { incomeAccountId: first })).status).toBe(422);
    expect((await owner.patch(`/invoices/${id}`, { incomeAccountId: null })).status).toBe(422);
    // The form sends it back unchanged, as null or as the default's own id.
    expect((await owner.patch(`/invoices/${id}`, { incomeAccountId: second, notes: 'x' })).status).toBe(200);
    const plain = await issued(10);
    const standard = (await get(plain)).incomeAccount.id;
    expect((await owner.patch(`/invoices/${plain}`, { incomeAccountId: standard })).status).toBe(200);
  });

  it('is an income account in use', async () => {
    const [cost, old] = [await account('Travel', 'expense'), await account('Old line')];
    await owner.patch(`/ledger/accounts/${old}`, { archived: true });
    for (const incomeAccountId of [cost, old, 'nope']) {
      expect((await owner.post('/invoices', { companyId, incomeAccountId, issueDate: '2026-10-01', items: [] })).status).toBe(400);
    }
    // One archived or deleted after it was chosen does not stop the invoice from going out.
    const [archived, deleted] = [await account('Archived later'), await account('Deleted later')];
    const [a, d] = [await draft(10, { incomeAccountId: archived }), await draft(10, { incomeAccountId: deleted })];
    await owner.patch(`/ledger/accounts/${archived}`, { archived: true });
    expect((await owner.del(`/ledger/accounts/${deleted}`)).status).toBe(200);
    for (const id of [a, d]) expect((await owner.post(`/invoices/${id}/mark-sent`)).status).toBe(200);
    expect(await ledgerOf(a, archived)).toEqual({ USD: -10 });
    expect(await ledgerOf(d, '4000')).toEqual({ USD: -10 });
  });
});

describe('taking an invoice off', () => {
  it('a draft goes; an issued one without payments goes with its receivable; one with payments stays', async () => {
    const [plain, sent, paid] = [await draft(10), await issued(20), await issued(30)];
    await pay(paid, 30);
    expect((await owner.del(`/invoices/${plain}`)).status).toBe(200);
    expect((await owner.del(`/invoices/${sent}`)).status).toBe(200);
    expect(await ledgerOf(sent, '1100')).toEqual({});
    const refused = await owner.del(`/invoices/${paid}`);
    expect(refused.status).toBe(422);
    expect((await json(refused)).error.details).toMatchObject({ code: 'has_payments' });
    expect(await eventsOf(sent, 'invoice.updated')).toEqual([expect.objectContaining({ change: 'deleted' })]);
  });

  it('reminders are paused and resumed for one invoice', async () => {
    const id = await issued(10);
    expect((await json(owner.patch(`/invoices/${id}`, { remindersPaused: true }))).remindersPaused).toBe(true);
    expect((await json(owner.patch(`/invoices/${id}`, { remindersPaused: false }))).remindersPaused).toBe(false);
  });
});
