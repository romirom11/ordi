/**
 * What settles an invoice, and when: only an issued one can be paid or
 * credited, in its own currency or the one its client pays in, never past its
 * total even by two requests at once; and every step is mirrored in the ledger,
 * so receivables there equal what the invoices still ask for.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { getDb, schema, eq, sql } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json, setTestSmtp } from './helpers';
import { seedChartOfAccounts } from '../seed-baseline';

// What the mail server does while a send is in progress; each test may slow it down.
let duringSend: () => Promise<void> = async () => {};
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async () => { await duringSend(); return { messageId: '<settle@ordi.test>' }; }, verify: async () => true }) },
}));

let owner: ReturnType<typeof reqAs>;
let companyId: string;

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  companyId = (await json(owner.post('/companies', { name: 'Settle Ltd', status: 'active', billingEmail: 'ap@settle.test' }))).id;
});

afterAll(async () => { await setTestSmtp(false); });

async function draft(unitPrice: number, extra: Record<string, unknown> = {}): Promise<string> {
  return (await json(owner.post('/invoices', {
    companyId, issueDate: '2026-10-01', dueDate: '2026-10-31', items: [{ description: 'Work', quantity: 1, unitPrice }], ...extra,
  }))).id;
}
async function issued(unitPrice: number, extra: Record<string, unknown> = {}): Promise<string> {
  const id = await draft(unitPrice, extra);
  expect((await owner.post(`/invoices/${id}/mark-sent`)).status).toBe(200);
  return id;
}
const get = (id: string) => json(owner.get(`/invoices/${id}`));
const pay = (id: string, amount: number, currency = 'USD', extra: Record<string, unknown> = {}) =>
  owner.post(`/invoices/${id}/payments`, { amount, currency, date: '2026-10-05', ...extra });

/** Σ debit − Σ credit on an account, per currency, over the postings of one invoice's documents. */
async function ledgerOf(id: string, code: string): Promise<Record<string, number>> {
  const { db } = getDb();
  const rows = await db.execute(sql`
    with docs as (
      select ${id}::text as id
      union all select id from payments where invoice_id = ${id}
      union all select id from credit_notes where invoice_id = ${id}
      union all select (diff->'paymentId'->>'from') from activity_log where entity_id = ${id} and action = 'payment_deleted'
      union all select (diff->'creditNoteId'->>'from') from activity_log where entity_id = ${id} and action = 'credit_note_deleted'
    ), txs as (
      select t.id from ledger_transactions t join docs d on d.id = t.source_id
    ), every_tx as (
      select id from txs union select t.id from ledger_transactions t join txs on t.source_id = txs.id and t.source_type = 'reversal'
    )
    select p.currency, sum(case when p.direction = 'debit' then p.amount else -p.amount end) as net
    from ledger_postings p join accounts a on a.id = p.account_id
    where p.transaction_id in (select id from every_tx) and a.code = ${code} group by p.currency`) as any[];
  return Object.fromEntries(rows.filter((r) => Number(r.net) !== 0).map((r) => [r.currency, Number(r.net)]));
}

describe('marking an invoice as sent', () => {
  it('issues a draft without mail: status, date, frozen details and the receivable', async () => {
    const id = await issued(120);
    const inv = await get(id);
    expect(inv.status).toBe('sent');
    expect(inv.sentAt).toBeTruthy();
    // No email went out, so none is listed.
    expect(inv.sends).toEqual([]);
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 120 });
    expect(await ledgerOf(id, '4000')).toEqual({ USD: -120 });
  });

  it('works once: an invoice already out is refused', async () => {
    const id = await issued(10);
    expect((await owner.post(`/invoices/${id}/mark-sent`)).status).toBe(422);
  });
});

describe('only an issued invoice can be settled', () => {
  it('a draft takes neither a payment nor a credit note', async () => {
    const id = await draft(100);
    const res = await pay(id, 100);
    expect(res.status).toBe(422);
    expect((await json(res)).error.message).toMatch(/still a draft/);
    expect((await owner.post(`/invoices/${id}/credit-notes`, { amount: 10, reason: 'x', date: '2026-10-02' })).status).toBe(422);
    const inv = await get(id);
    expect(inv.status).toBe('draft');
    expect(Number(inv.amountPaid)).toBe(0);
  });

  it('a credit note does not bring a canceled invoice back as paid', async () => {
    const id = await issued(100);
    await owner.post(`/invoices/${id}/cancel`);
    expect((await owner.post(`/invoices/${id}/credit-notes`, { amount: 100, reason: 'x', date: '2026-10-02' })).status).toBe(422);
    expect((await get(id)).status).toBe('canceled');
  });

  it('a draft paid before drafts refused payments returns to draft when the payment goes', async () => {
    const id = await draft(100);
    const { db } = getDb();
    await db.insert(schema.payments).values({ id: 'LEGACYPAYMENT0000000000001', invoiceId: id, amount: '100', currency: 'USD', date: '2026-10-02' });
    await db.update(schema.invoices).set({ status: 'paid', amountPaid: '100' }).where(eq(schema.invoices.id, id));
    expect((await owner.del('/payments/LEGACYPAYMENT0000000000001')).status).toBe(200);
    const inv = await get(id);
    expect(inv.status).toBe('draft');
    expect(Number(inv.amountPaid)).toBe(0);
  });
});

describe('the currency of a payment', () => {
  it('another currency is refused, not taken at face value', async () => {
    const id = await issued(100);
    const res = await pay(id, 100, 'UAH');
    expect(res.status).toBe(400);
    expect((await get(id)).status).toBe('sent');
  });

  it('what arrived has to be in the currency the invoice says the client pays in', async () => {
    const id = await issued(100);
    expect((await pay(id, 100, 'USD', { received: { amount: 100, currency: 'UAH' } })).status).toBe(400);
    expect((await get(id)).status).toBe('sent');
  });

  it('fractions of a cent are settled before the check, so the books agree', async () => {
    const id = await issued(10.07);
    expect((await pay(id, 10.075)).status).toBe(201);
    const inv = await get(id);
    expect(inv.status).toBe('paid');
    expect(Number(inv.amountPaid)).toBe(10.07);
    expect(await ledgerOf(id, '1100')).toEqual({});
    expect((await pay(await issued(5), 0.001)).status).toBe(400);
  });

  it('the currency the client pays in converts at the invoice’s rate', async () => {
    const id = await issued(100, { paymentCurrency: 'UAH', exchangeRate: 40 });
    // The reported case: 100 UAH closed a 100 USD invoice.
    expect((await pay(id, 100, 'UAH')).status).toBe(201);
    let inv = await get(id);
    expect(inv.status).toBe('partially_paid');
    expect(Number(inv.amountPaid)).toBe(2.5);
    expect((await pay(id, 3900, 'UAH')).status).toBe(201);
    inv = await get(id);
    expect(inv.status).toBe('paid');
    expect(inv.payments.map((p: any) => [Number(p.amount), p.currency, Number(p.receivedAmount), p.receivedCurrency]).sort())
      .toEqual([[2.5, 'USD', 100, 'UAH'], [97.5, 'USD', 3900, 'UAH']]);
    // The bank got hryvnias, the receivable closed in dollars.
    expect(await ledgerOf(id, '1000')).toEqual({ UAH: 4000 });
    expect(await ledgerOf(id, '1100')).toEqual({});
    expect(await ledgerOf(id, '3900')).toEqual({ UAH: -4000, USD: 100 });
    // An account's balance never adds the two.
    const exchange = (await json(owner.get('/ledger/accounts'))).data.find((a: any) => a.code === '3900');
    const balance = await json(owner.get(`/ledger/accounts/${exchange.id}/balance`));
    expect(balance.balance).toBeNull();
    expect(balance.balances).toEqual([{ currency: 'UAH', balance: 4000 }, { currency: 'USD', balance: -100 }]);
  });

  it('the full equivalent closes the balance even when converting it back misses a cent', async () => {
    const id = await issued(333.33, { paymentCurrency: 'JPY', exchangeRate: 0.013 });
    const res = await pay(id, 4.33, 'JPY');
    expect(res.status).toBe(201);
    expect((await get(id)).status).toBe('paid');
  });

  it('an amount settled at another rate records what arrived', async () => {
    const id = await issued(100, { paymentCurrency: 'UAH', exchangeRate: 40 });
    expect((await pay(id, 100, 'USD', { received: { amount: 4100, currency: 'UAH' } })).status).toBe(201);
    expect((await get(id)).status).toBe('paid');
    expect(await ledgerOf(id, '1000')).toEqual({ UAH: 4100 });
  });
});

describe('two requests at once', () => {
  it('a draft edited while its mail goes out is not issued: the client got another total', async () => {
    await setTestSmtp(true);
    const id = await draft(100);
    const version = (await get(id)).version;
    duringSend = async () => {
      expect((await owner.patch(`/invoices/${id}`, { version, items: [{ description: 'Work', quantity: 1, unitPrice: 150 }] })).status).toBe(200);
    };
    const res = await owner.post(`/invoices/${id}/send`, {});
    duringSend = async () => {};
    expect(res.status).toBe(422);
    expect((await json(res)).error.details.code).toBe('changed_while_sending');
    const inv = await get(id);
    expect([inv.status, Number(inv.total)]).toEqual(['draft', 150]);
    // The page still tells that a mail went out, and to whom.
    expect(inv.sends).toMatchObject([{ to: 'ap@settle.test' }]);
    expect(await ledgerOf(id, '1100')).toEqual({});
  });

  it('a draft edited and issued by someone else, or canceled, while its mail goes out is reported too', async () => {
    await setTestSmtp(true);
    const reissued = await draft(100);
    const version = (await get(reissued)).version;
    duringSend = async () => {
      await owner.patch(`/invoices/${reissued}`, { version, items: [{ description: 'Work', quantity: 1, unitPrice: 150 }] });
      expect((await owner.post(`/invoices/${reissued}/mark-sent`, {})).status).toBe(200);
    };
    const first = await owner.post(`/invoices/${reissued}/send`, {});
    const canceled = await issued(100);
    duringSend = async () => { expect((await owner.post(`/invoices/${canceled}/cancel`, {})).status).toBe(200); };
    const second = await owner.post(`/invoices/${canceled}/send`, {});
    duringSend = async () => {};
    for (const res of [first, second]) {
      expect(res.status).toBe(422);
      expect((await json(res)).error.details.code).toBe('changed_while_sending');
    }
    expect((await get(reissued)).status).toBe('sent');
    expect((await get(canceled)).status).toBe('canceled');
  });

  it('the client opening the invoice does not undo a payment landing meanwhile', async () => {
    const id = await issued(100);
    const { publicToken } = await get(id);
    await Promise.all([pay(id, 100), owner.get(`/i/${publicToken}`), owner.get(`/i/${publicToken}`)]);
    expect((await get(id)).status).toBe('paid');
  });

  it('two payments of 70 against 100: one lands, one is refused', async () => {
    const id = await issued(100);
    const codes = (await Promise.all([pay(id, 70), pay(id, 70)])).map((r) => r.status).sort();
    expect(codes).toEqual([201, 422]);
    const inv = await get(id);
    expect(Number(inv.amountPaid)).toBe(70);
    expect(inv.payments).toHaveLength(1);
  });

  it('a payment and a credit note cannot settle the same money twice', async () => {
    const id = await issued(100);
    const codes = (await Promise.all([
      pay(id, 100), owner.post(`/invoices/${id}/credit-notes`, { amount: 100, reason: 'x', date: '2026-10-02' }),
    ])).map((r) => r.status).sort();
    expect(codes).toEqual([201, 422]);
  });

  it('marking sent twice books the receivable once', async () => {
    const id = await draft(50);
    const codes = (await Promise.all([owner.post(`/invoices/${id}/mark-sent`), owner.post(`/invoices/${id}/mark-sent`)])).map((r) => r.status).sort();
    expect(codes).toEqual([200, 422]);
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 50 });
  });
});

describe('the ledger follows the invoice', () => {
  it('payment 40 and credit 20 on 120 leave 60 receivable and 100 earned', async () => {
    const id = await issued(120);
    await pay(id, 40);
    const note = await json(owner.post(`/invoices/${id}/credit-notes`, { amount: 20, reason: 'scope cut', date: '2026-10-06' }));
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 60 });
    expect(await ledgerOf(id, '4000')).toEqual({ USD: -100 });
    // Taking the credit note back restores both.
    expect((await owner.del(`/credit-notes/${note.id}`)).status).toBe(200);
    expect(await ledgerOf(id, '1100')).toEqual({ USD: 80 });
    expect(Number((await get(id)).amountCredited)).toBe(0);
  });

  it('canceling a credited invoice clears its receivable and revenue', async () => {
    const id = await issued(120);
    await owner.post(`/invoices/${id}/credit-notes`, { amount: 20, reason: 'x', date: '2026-10-06' });
    expect((await owner.post(`/invoices/${id}/cancel`)).status).toBe(200);
    expect(await ledgerOf(id, '1100')).toEqual({});
    expect(await ledgerOf(id, '4000')).toEqual({});
  });

  it('deleting a sent invoice takes its receivable with it; one with payments is refused', async () => {
    const id = await issued(80);
    expect((await owner.del(`/invoices/${id}`)).status).toBe(200);
    expect(await ledgerOf(id, '1100')).toEqual({});
    const paidId = await issued(80);
    await pay(paidId, 30);
    const res = await owner.del(`/invoices/${paidId}`);
    expect(res.status).toBe(422);
    expect((await json(res)).error.details.code).toBe('has_payments');
  });

  it('a manual entry has to balance in each currency', async () => {
    const accounts = (await json(owner.get('/ledger/accounts'))).data as any[];
    const byCode = (code: string) => accounts.find((a) => a.code === code).id;
    const res = await owner.post('/ledger/transactions', {
      date: '2026-10-01', postings: [
        { accountId: byCode('1000'), direction: 'debit', amount: 100, currency: 'UAH' },
        { accountId: byCode('3000'), direction: 'credit', amount: 100, currency: 'USD' },
      ],
    });
    expect(res.status).toBe(422);
  });
});

describe('an issued invoice keeps its amounts', () => {
  it('refuses a new currency or discount, accepts the unchanged values the form sends back', async () => {
    const id = await issued(100);
    const inv = await get(id);
    expect((await owner.patch(`/invoices/${id}`, { version: inv.version, currency: 'EUR' })).status).toBe(422);
    expect((await owner.patch(`/invoices/${id}`, { version: inv.version, discountType: 'fixed', discountValue: 20 })).status).toBe(422);
    const res = await owner.patch(`/invoices/${id}`, {
      version: inv.version, currency: 'USD', discountType: 'none', discountValue: 0, discountBeforeTax: true, dueDate: '2026-11-30',
    });
    expect(res.status).toBe(200);
    const after = await json(res);
    expect(after.dueDate).toBe('2026-11-30');
    expect(Number(after.total)).toBe(100);
  });
});
