/** Recurring invoices over MCP: what is sent to the API, and which calls wait for a person because ordi would email a client later. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpCallNeedsApproval } from '@ordi/shared';
import { buildServer, type ProposedCall } from './server';
import { OrdiClient } from './client';

const RATES = [{ id: 'vat', name: 'VAT', ratePercent: '20.000' }, { id: 'low', name: 'Reduced', ratePercent: '7.000' }];
const RULE = {
  id: 'r1', companyId: 'c1', companyName: 'Acme', billingEmail: 'ap@acme.test', projectId: null, projectName: null, frequency: 'monthly',
  nextIssueDate: '2027-01-01', endDate: null, status: 'active', autoSend: false, currency: 'EUR', language: 'en', total: 120, version: 4,
  itemsTemplate: [{ description: 'Retainer', quantity: 1, unitPrice: 100, taxRateId: 'vat' }], lastInvoice: null,
};

async function connect(rule: Partial<typeof RULE> = {}, asks = false) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const writes: [string, string, unknown?][] = [];
  const proposed: ProposedCall[] = [];
  const current = { ...RULE, ...rule };
  api.get = async (path: string): Promise<any> => (path === '/tax-rates' ? { data: RATES } : path === '/recurring-invoices' ? { data: [current], mailConfigured: false } : current);
  api.post = async (path: string, body?: unknown): Promise<any> => { writes.push(['post', path, body]); return { id: 'r1' }; };
  api.patch = async (path: string, body?: unknown): Promise<any> => { writes.push(['patch', path, body]); return current; };
  api.del = async (path: string): Promise<any> => { writes.push(['del', path]); return { ok: true }; };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api, asks ? { confirm: { propose: async (c) => { proposed.push(c); return { proposalId: 'p1', waitingOn: 'Olena' }; } } } : {}).connect(serverTransport);
  await client.connect(clientTransport);
  const text = async (name: string, args: Record<string, unknown> = {}) => ((await client.callTool({ name, arguments: args })).content as any)[0].text as string;
  return { text, call: async (name: string, args?: Record<string, unknown>) => JSON.parse(await text(name, args)), api, writes, proposed };
}

const NEW = { companyId: 'c1', items: [{ description: 'Retainer', unitPrice: 100 }], frequency: 'monthly', nextIssueDate: '2027-01-01', currency: 'EUR' };

describe('recurring invoices', () => {
  it('lists them with the tax by name and where the email goes', async () => {
    const { call } = await connect();
    expect(await call('list_recurring_invoices')).toEqual({ mailConfigured: false, recurringInvoices: [{
      id: 'r1', companyId: 'c1', client: 'Acme', projectId: null, project: null, status: 'active', frequency: 'monthly', nextIssueDate: '2027-01-01', endDate: null,
      total: 120, currency: 'EUR', language: 'en', items: [{ description: 'Retainer', quantity: 1, unitPrice: 100, taxRate: 'VAT' }],
      autoSend: false, sendsTo: 'ap@acme.test', lastInvoice: null,
    }] });
  });

  it('creates one with the tax named by name or percent; an unknown one answers with those there are', async () => {
    const { call, text, writes } = await connect();
    await call('create_recurring_invoice', { ...NEW, taxRate: '20%' });
    expect(writes).toEqual([['post', '/recurring-invoices', {
      companyId: 'c1', frequency: 'monthly', nextIssueDate: '2027-01-01', currency: 'EUR',
      itemsTemplate: [{ description: 'Retainer', unitPrice: 100, quantity: 1, taxRateId: 'vat' }],
    }]]);
    expect(await text('create_recurring_invoice', { ...NEW, taxRate: 'GST' })).toMatch(/No tax rate "GST"\. There are: VAT \(20%\), Reduced \(7%\)/);
    expect(writes).toHaveLength(1);
  });

  it('changes only what the call names, and keeps the tax when the lines are replaced', async () => {
    const { call, writes } = await connect();
    await call('update_recurring_invoice', { recurringInvoiceId: 'r1', status: 'paused' });
    await call('update_recurring_invoice', { recurringInvoiceId: 'r1', items: [{ description: 'Support', unitPrice: 50 }] });
    await call('update_recurring_invoice', { recurringInvoiceId: 'r1', taxRate: null });
    await call('delete_recurring_invoice', { recurringInvoiceId: 'r1' });
    expect(writes).toEqual([
      ['patch', '/recurring-invoices/r1', { status: 'paused', version: 4 }],
      ['patch', '/recurring-invoices/r1', { itemsTemplate: [{ description: 'Support', quantity: 1, unitPrice: 50, taxRateId: 'vat' }], version: 4 }],
      ['patch', '/recurring-invoices/r1', { itemsTemplate: [{ description: 'Retainer', quantity: 1, unitPrice: 100, taxRateId: null }], version: 4 }],
      ['del', '/recurring-invoices/r1'],
    ]);
  });

  it('a write that went through is a success even when the rule cannot be read back', async () => {
    const { call, api, writes } = await connect();
    const get = api.get;
    api.get = async (path: string): Promise<any> => { if (writes.length) throw new Error('timeout'); return get(path); };
    expect(await call('create_recurring_invoice', NEW)).toMatchObject({ id: 'r1', created: true, note: expect.stringMatching(/timeout.*Do not repeat/) });
    writes.length = 0;
    expect(await call('update_recurring_invoice', { recurringInvoiceId: 'r1', status: 'paused' })).toMatchObject({ id: 'r1', updated: true });
    expect(writes).toHaveLength(1);
  });

  it('does not guess the tax of new lines when the old ones differed', async () => {
    const { text, writes } = await connect({ itemsTemplate: [...RULE.itemsTemplate, { description: 'Books', quantity: 1, unitPrice: 5, taxRateId: 'low' }] });
    expect(await text('update_recurring_invoice', { recurringInvoiceId: 'r1', items: [{ description: 'Support', unitPrice: 50 }] })).toMatch(/different tax rates/);
    expect(writes).toEqual([]);
  });
});

describe('under the confirm policy', () => {
  it('a rule that leaves drafts is created at once; one that emails the client waits', async () => {
    expect(mcpCallNeedsApproval('create_recurring_invoice', { ...NEW, autoSend: false })).toBe(false);
    const { call, writes, proposed } = await connect({}, true);
    await call('create_recurring_invoice', NEW);
    expect(writes).toHaveLength(1);
    expect(await call('create_recurring_invoice', { ...NEW, autoSend: true })).toMatchObject({ proposed: true, waitingOn: 'Olena' });
    expect(proposed.map((p) => p.tool)).toEqual(['create_recurring_invoice']);
    expect(writes).toHaveLength(1);
  });

  it('a change waits when the rule it leaves emails the client, and only then', async () => {
    const waits = async (rule: Partial<typeof RULE>, change: Record<string, unknown>) => {
      const { call, writes, proposed } = await connect(rule, true);
      const res = await call('update_recurring_invoice', { recurringInvoiceId: 'r1', ...change });
      expect(writes.length + proposed.length).toBe(1);
      if (res.proposed) expect(proposed[0]).toEqual({ tool: 'update_recurring_invoice', arguments: { recurringInvoiceId: 'r1', ...change, version: 4 }, target: 'r1' });
      return !!res.proposed;
    };
    expect(await waits({}, { autoSend: true })).toBe(true);
    expect(await waits({ autoSend: true }, { items: [{ description: 'More', unitPrice: 900 }] })).toBe(true);
    expect(await waits({ autoSend: true, status: 'paused' }, { status: 'active' })).toBe(true);
    expect(await waits({}, { items: [{ description: 'More', unitPrice: 900 }] })).toBe(false);
    expect(await waits({ autoSend: true }, { status: 'paused' })).toBe(false);
    expect(await waits({ autoSend: true }, { autoSend: false })).toBe(false);
    expect(await waits({ status: 'paused' }, { autoSend: true })).toBe(false);
    expect(await waits({ status: 'paused' }, { status: 'active' })).toBe(false);
  });

  it('a call names no version but the one it is judged by', async () => {
    const { text, writes, proposed } = await connect({}, true);
    for (const version of [3, 5]) expect(await text('update_recurring_invoice', { recurringInvoiceId: 'r1', currency: 'USD', version })).toMatch(/changed since then/);
    expect([writes, proposed]).toEqual([[], []]);
  });

  it('deleting one always waits', async () => {
    const { call, writes } = await connect({}, true);
    expect((await call('delete_recurring_invoice', { recurringInvoiceId: 'r1' })).proposed).toBe(true);
    expect(writes).toEqual([]);
  });
});
