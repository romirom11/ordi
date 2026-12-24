/** The expense tools take names where the screen has pickers, and send what the screen sends. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS } from '@ordi/shared';
import { buildServer } from './server';
import { OrdiClient } from './client';

const ROW = { id: 'e1', date: '2026-05-02', description: 'Servers', amount: '10.10', currency: 'USD', billable: false, categoryId: 'c1', categoryName: 'Hosting', projectId: 'p1', projectName: 'Website', companyId: 'a1', companyName: 'Acme', deletedAt: null };
const ANSWERS: Record<string, unknown> = {
  'GET /expense-categories': { data: [{ id: 'c1', name: 'Hosting', accountId: null }, { id: 'c2', name: 'Travel', accountId: null }] },
  'GET /projects': { data: [
    { id: 'p1', key: 'WEB', name: 'Website', companyId: 'a1' }, { id: 'p2', key: 'INT', name: 'Internal', companyId: null },
    { id: 'p3', key: 'SHA', name: 'Shop', companyId: 'a1' }, { id: 'p4', key: 'SHB', name: 'Shop', companyId: 'b1' },
  ] },
  'POST /expenses': { id: 'e9' },
  'PATCH /expenses/e1': ROW,
  'PATCH /expenses/e2': { id: 'e2', payrollHidden: true },
};

async function connect(expenses: unknown[] = [ROW], more: object = {}) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const requests: string[] = [];
  const writes: unknown[] = [];
  const answer = (method: string) => async (path: string, body?: unknown): Promise<any> => {
    requests.push(`${method} ${path}`);
    if (method !== 'GET') writes.push(body);
    return path.startsWith('/expenses') && method === 'GET' ? { data: expenses, ...more } : ANSWERS[`${method} ${path}`] ?? { ok: true };
  };
  api.get = answer('GET'); api.post = answer('POST'); api.patch = answer('PATCH'); api.del = answer('DELETE');
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(serverTransport);
  await client.connect(clientTransport);
  const text = async (name: string, args: Record<string, unknown> = {}) => ((await client.callTool({ name, arguments: args })).content as any)[0].text as string;
  return { text, call: async (name: string, args?: Record<string, unknown>) => JSON.parse(await text(name, args)), requests, writes };
}

describe('expense tools', () => {
  it('lists by names, with a total per currency over everything that matches', async () => {
    const { call, requests } = await connect([ROW, { ...ROW, id: 'e2', amount: '0.20' }, { ...ROW, id: 'e3', amount: '5.00', currency: 'EUR' }]);
    const res = await call('list_expenses', { from: '2026-05-01', to: '2026-05-31', category: 'hosting', project: 'web', limit: 1 });
    expect(requests.at(-1)).toBe('GET /expenses?from=2026-05-01&to=2026-05-31&categoryId=c1&projectId=p1');
    expect(res).toEqual({
      count: 3, totals: [{ currency: 'USD', amount: 10.3 }, { currency: 'EUR', amount: 5 }],
      expenses: [{ id: 'e1', date: '2026-05-02', description: 'Servers', amount: 10.1, currency: 'USD', category: 'Hosting', project: 'Website', projectId: 'p1', client: 'Acme', companyId: 'a1', billable: false }],
    });
    await call('list_expenses', { category: 'none' });
    expect(requests.at(-1)).toBe('GET /expenses?categoryId=none');
  });

  it('says when payroll was left out, and when a correction made the expense payroll', async () => {
    const note = async (more: object) => (await (await connect([ROW], more)).call('list_expenses')).note;
    expect(await note({ payrollHidden: true })).toBe('Payroll expenses are not in the list or the totals: they are shown in ordi to people with finance.read_costs, and never in a messenger.');
    expect(await note({ payrollHidden: false })).toBeUndefined();
    const { call } = await connect();
    expect(await call('update_expense', { expenseId: 'e2', category: 'Travel' })).toEqual({ id: 'e2', note: expect.stringContaining('no longer sees it') });
  });

  it('records one with its category, project and the project’s client', async () => {
    const { call, writes } = await connect();
    const base = { amount: 12, currency: 'USD', date: '2026-05-02', description: 'Fonts &amp; icons' };
    expect(await call('create_expense', { ...base, category: 'Travel', project: 'Website' })).toEqual({ id: 'e9', amount: 12, currency: 'USD', date: '2026-05-02', category: 'Travel', project: 'Website' });
    await call('create_expense', { ...base, project: 'p1', companyId: 'b1' });
    await call('create_expense', base);
    const sent = { amount: 12, currency: 'USD', date: '2026-05-02', description: 'Fonts & icons' };
    expect(writes).toEqual([
      { ...sent, categoryId: 'c2', projectId: 'p1', companyId: 'a1' },
      { ...sent, categoryId: null, projectId: 'p1', companyId: 'b1' },
      { ...sent, categoryId: null, projectId: null, companyId: null },
    ]);
  });

  it('changes only what the call names, and null clears', async () => {
    const { call, writes, requests } = await connect();
    expect(await call('update_expense', { expenseId: 'e1', amount: 9 })).toMatchObject({ id: 'e1', category: 'Hosting' });
    await call('update_expense', { expenseId: 'e1', category: null, project: null });
    await call('update_expense', { expenseId: 'e1', project: 'WEB' });
    // A project without a client leaves the client as it was.
    await call('update_expense', { expenseId: 'e1', project: 'INT' });
    expect(writes).toEqual([{ amount: 9 }, { categoryId: null, projectId: null }, { projectId: 'p1', companyId: 'a1' }, { projectId: 'p2' }]);
    await call('delete_expense', { expenseId: 'e1' });
    expect(requests.at(-1)).toBe('DELETE /expenses/e1');
  });

  it('answers an unknown name with the existing ones, and writes nothing', async () => {
    const { text, writes } = await connect();
    const base = { amount: 12, currency: 'USD', date: '2026-05-02', description: 'X' };
    expect(await text('create_expense', { ...base, category: 'Food' })).toContain('There are: Hosting, Travel.');
    expect(await text('update_expense', { expenseId: 'e1', project: 'Nope' })).toContain('Website (WEB), Internal (INT)');
    expect(await text('create_expense', { ...base, project: 'Shop' })).toContain('Shop (SHA), Shop (SHB). Pass the key.');
    expect(await text('create_expense', { ...base, date: 'yesterday' })).toContain('YYYY-MM-DD');
    expect(writes).toEqual([]);
  });

  it('only the delete waits for approval', () => {
    const kinds = Object.fromEntries(['list_expenses', 'list_expense_categories', 'create_expense_category', 'create_expense', 'update_expense', 'delete_expense'].map((n) => [n, (MCP_TOOLS as any)[n].kind]));
    expect(kinds).toEqual({ list_expenses: 'read', list_expense_categories: 'read', create_expense_category: 'write', create_expense: 'write', update_expense: 'write', delete_expense: 'destructive' });
  });
});
