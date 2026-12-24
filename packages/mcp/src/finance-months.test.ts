/** What the finance dashboard shows, over MCP: the period goes through, and one currency can be asked for. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './server';
import { OrdiClient } from './client';

const row = (month: string, currency: string) => ({ month, currency, moneyIn: 5, payments: 5, otherIncome: 0, moneyOut: 2, difference: 3, owed: 1 });
const MONTHS = {
  period: { from: '2026-01-01', to: '2026-02-28' },
  currencies: [{ currency: 'USD', documents: 3 }, { currency: 'UAH', documents: 1 }],
  months: [row('2026-01', 'UAH'), row('2026-01', 'USD'), row('2026-02', 'UAH'), row('2026-02', 'USD')],
};

async function connect(payrollHidden = false) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const reads: string[] = [];
  api.get = async (path: string) => { reads.push(path); return (path.startsWith('/finance/months') ? { ...MONTHS, payrollHidden } : { invoicedPaid: [] }) as any; };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(serverTransport);
  await client.connect(clientTransport);
  const raw = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  const call = async (name: string, args?: Record<string, unknown>) => JSON.parse(((await raw(name, args)).content as any)[0].text);
  return { call, raw, reads };
}

describe('get_money_by_month', () => {
  it('asks for the period and gives every currency its own rows', async () => {
    const { call, reads } = await connect();
    expect(await call('get_money_by_month', { from: '2026-01-01', to: '2026-02-28' })).toEqual({ period: MONTHS.period, currencies: ['USD', 'UAH'], months: MONTHS.months });
    await call('get_money_by_month');
    expect(reads).toEqual(['/finance/months?from=2026-01-01&to=2026-02-28', '/finance/months']);
  });

  it('narrows to one currency, however it is typed', async () => {
    const { call } = await connect();
    expect((await call('get_money_by_month', { currency: 'uah' })).months.map((m: any) => m.currency)).toEqual(['UAH', 'UAH']);
  });

  it('says when payroll was left out', async () => {
    const { call } = await connect(true);
    expect((await call('get_money_by_month')).note).toBe('Payroll was recorded in this period and is not in moneyOut: that needs finance.read_costs.');
  });

  it('takes only whole dates', async () => {
    const { raw, reads } = await connect();
    expect((await raw('get_money_by_month', { from: '2026-01' })).isError).toBe(true);
    expect(reads).toEqual([]);
  });
});

describe('get_finance_summary', () => {
  it('is the dashboard for the period given', async () => {
    const { call, reads } = await connect();
    expect(await call('get_finance_summary', { from: '2026-01-01' })).toEqual({ invoicedPaid: [] });
    expect(reads).toEqual(['/finance/dashboard?from=2026-01-01']);
  });
});
