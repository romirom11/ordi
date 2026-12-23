/** Invoice and quote numbers follow the pattern and the reset set in Settings → Finance. */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb, schema } from '@ordi/db';
import { json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { seedChartOfAccounts } from '../seed-baseline';

let owner: ReturnType<typeof reqAs>;
let companyId: string;
const YEAR = new Date().getUTCFullYear();

const make = async (kind: 'invoices' | 'quotes' = 'invoices') => {
  const { id } = await json(owner.post(`/${kind}`, { companyId, issueDate: '2026-12-01', items: [{ description: 'Work', quantity: 1, unitPrice: 10 }] }));
  return json(owner.get(`/${kind}/${id}`));
};
const numberOf = async (kind?: 'invoices' | 'quotes') => (await make(kind)).number as string;
const set = (body: Record<string, unknown>) => owner.patch('/number-sequences', { docType: 'invoice', ...body });

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  owner = reqAs((await seedRolesAndUsers()).owner!.cookie);
  companyId = (await json(owner.post('/companies', { name: 'Acme', status: 'active' }))).id;
});
beforeEach(async () => {
  const { db } = getDb();
  await db.delete(schema.invoiceItems); await db.delete(schema.invoices);
  await db.delete(schema.quoteItems); await db.delete(schema.quotes);
  await db.delete(schema.numberSequences);
});

describe('document numbers', () => {
  it('start with the default pattern, and a pattern set before the first document holds', async () => {
    expect(await numberOf('quotes')).toBe(`QUO-${YEAR}-0001`);
    const res = await json(set({ pattern: '{seq:3}/{YY}', resetPeriod: 'year' }));
    expect(res.data[0]).toMatchObject({ docType: 'invoice', pattern: '{seq:3}/{YY}', nextNumber: `001/${YEAR % 100}` });
    expect(await numberOf()).toBe(`001/${YEAR % 100}`);
    expect(await numberOf('quotes')).toBe(`QUO-${YEAR}-0002`);
  });

  it('a new pattern goes on with the count, and the next count can be set', async () => {
    await make(); await make();
    await set({ pattern: 'A-{seq}', resetPeriod: 'none' });
    expect(await numberOf()).toBe('A-3');
    await set({ pattern: 'A-{seq}', resetPeriod: 'none', nextValue: 120 });
    expect(await numberOf()).toBe('A-120');
  });

  it('passes over a number some document already has', async () => {
    const taken = [await numberOf(), await numberOf()];
    const { data } = await json(set({ pattern: 'INV-{YYYY}-{seq:4}', resetPeriod: 'year', nextValue: 1 }));
    expect(data[0].nextNumber).toBe(`INV-${YEAR}-0003`);
    const next = await numberOf();
    expect(taken).not.toContain(next);
    expect(next).toBe(data[0].nextNumber);
  });

  it('a new year starts over with the pattern that was set, and a running count goes on from it', async () => {
    const { db } = getDb();
    await db.insert(schema.numberSequences).values({ id: 'seq-old', docType: 'invoice', periodKey: String(YEAR - 1), lastValue: 57, pattern: 'F{YY}-{seq:2}', resetPeriod: 'year' });
    expect(await numberOf()).toBe(`F${YEAR % 100}-01`);
    await set({ pattern: 'F-{seq}', resetPeriod: 'none' });
    expect(await numberOf()).toBe('F-2');
    const { data } = await json(owner.get('/number-sequences'));
    expect(data[0]).toEqual({ docType: 'invoice', pattern: 'F-{seq}', resetPeriod: 'none', nextValue: 3, nextNumber: 'F-3' });
  });

  it('a running count stored by an older version goes on from its yearly row', async () => {
    const { db } = getDb();
    await db.insert(schema.numberSequences).values([
      { id: 'seq-a', docType: 'invoice', periodKey: String(YEAR - 1), lastValue: 90, pattern: 'X{seq}', resetPeriod: 'none' },
      { id: 'seq-b', docType: 'invoice', periodKey: String(YEAR), lastValue: 12, pattern: 'R{seq}', resetPeriod: 'none' },
    ]);
    expect([await numberOf(), await numberOf()]).toEqual(['R13', 'R14']);
  });

  it('a change of prefix after the count was set back keeps the count that was shown', async () => {
    await set({ pattern: 'A-{seq}', resetPeriod: 'none' });
    await make(); await make();
    expect((await json(set({ pattern: 'A-{seq}', resetPeriod: 'none', nextValue: 1 }))).data[0].nextNumber).toBe('A-3');
    expect((await json(set({ pattern: 'B-{seq}', resetPeriod: 'none' }))).data[0].nextNumber).toBe('B-3');
    expect(await numberOf()).toBe('B-3');
  });

  it('two documents at once get two numbers', async () => {
    const numbers = await Promise.all([numberOf(), numberOf(), numberOf()]);
    expect(new Set(numbers).size).toBe(3);
  });

  it('refuses a pattern that would repeat numbers, and a PDF of any number downloads', async () => {
    for (const body of [{ pattern: 'INV', resetPeriod: 'none' }, { pattern: 'INV-{seq}', resetPeriod: 'year' }, { pattern: 'INV-{DD}{seq}', resetPeriod: 'none' }]) {
      expect((await set(body)).status, body.pattern).toBe(400);
    }
    await set({ pattern: 'РФ/{seq}', resetPeriod: 'none' });
    const invoice = await make();
    expect(invoice.number).toBe('РФ/1');
    const pdf = await owner.get(`/invoices/${invoice.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-disposition')).toContain(encodeURIComponent('РФ/1.pdf'));
  });
});
