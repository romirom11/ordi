/** The invoice tools call what the invoice screens call, and answer with figures a model can use as they are. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS } from '@ordi/shared';
import { buildServer } from './server';
import { OrdiClient } from './client';

const INVOICE = {
  id: 'inv1', number: 'INV-0042', status: 'partially_paid', is_overdue: true, companyId: 'c1', companyName: 'Acme', projectId: 'p1', project: { id: 'p1', name: 'Site', key: 'SITE' },
  issueDate: '2026-10-01', dueDate: '2026-10-31', currency: 'USD', subtotal: '100.10', taxTotal: '0', total: '100.10', amountPaid: '30.00', amountCredited: 20,
  discountType: 'none', discountValue: '0', discountBeforeTax: true, language: 'en', notes: '', terms: 'Net 30', customFields: {},
  incomeAccount: { id: 'acc1', name: 'Support', code: null }, paymentCurrency: 'UAH', exchangeRate: '40', remindersPaused: true, publicToken: 'TOKEN', sentAt: '2026-10-01T10:00:00Z',
  items: [{ id: 'l1', description: 'Work', quantity: '2', unitPrice: '50.05', amount: '100.10', taxRateId: null }],
  payments: [{ id: 'pay1', amount: '30.00', currency: 'USD', receivedAmount: '1200.00', receivedCurrency: 'UAH', date: '2026-10-05', method: 'bank', reference: 'A1', notes: '' }],
  creditNotes: [{ id: 'cn1', amount: '20.00', date: '2026-10-06', reason: 'Discount' }],
};

async function connect(answers: Record<string, unknown> = {}) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't', publicUrl: 'https://ordi.test' });
  const calls: unknown[][] = [];
  const answer = (path: string) => (answers[path] ?? { ok: true }) as any;
  api.get = async (path: string) => { calls.push(['get', path]); return answer(path); };
  api.del = async (path: string) => { calls.push(['delete', path]); return answer(path); };
  for (const method of ['post', 'patch'] as const) api[method] = async (path: string, body?: unknown) => { calls.push([method, path, body]); return answer(path); };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(serverTransport);
  await client.connect(clientTransport);
  const raw = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as any;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await raw(name, args);
    expect(res.isError, res.content[0].text).toBeFalsy();
    return JSON.parse(res.content[0].text);
  };
  return { call, raw, calls, client };
}

describe('reading invoices', () => {
  it('lists by client, project, status and period, with what is still owed', async () => {
    const path = '/invoices?companyId=c1&projectId=p1&status=sent&from=2026-10-01&to=2026-10-31&limit=20';
    const { call, calls } = await connect({ [path]: { data: [INVOICE, { ...INVOICE, id: 'inv2', status: 'draft', amountPaid: '0', amountCredited: 0 }], nextCursor: 'next' } });
    const res = await call('list_invoices', { companyId: 'c1', projectId: 'p1', status: 'sent', from: '2026-10-01', to: '2026-10-31', limit: 20 });
    expect(calls).toEqual([['get', path]]);
    expect(res.nextCursor).toBe('next');
    expect(res.data[0]).toMatchObject({ number: 'INV-0042', overdue: true, total: 100.1, paid: 30, credited: 20, outstanding: 50.1 });
    expect(res.data[1].outstanding).toBe(0);
  });

  it('shows one with the ids its corrections need, and no bare token', async () => {
    const { call } = await connect({ '/invoices/inv1': INVOICE, '/invoices/d1': { ...INVOICE, id: 'd1', status: 'draft', sentAt: null } });
    const inv = await call('get_invoice', { invoiceId: 'inv1' });
    expect(inv).toMatchObject({
      projectName: 'Site', category: { id: 'acc1', name: 'Support' }, remindersPaused: true, publicUrl: 'https://ordi.test/i/TOKEN',
      items: [{ id: 'l1', quantity: 2, unitPrice: 50.05 }],
      payments: [{ id: 'pay1', amount: 30, received: { amount: 1200, currency: 'UAH' } }], creditNotes: [{ id: 'cn1', amount: 20 }],
    });
    expect(inv).not.toHaveProperty('publicToken');
    expect((await call('get_invoice', { invoiceId: 'd1' })).publicUrl).toBeNull();
  });

  it('offers the choices of the form', async () => {
    const { call } = await connect({
      '/tax-rates': { data: [{ id: 't1', name: 'VAT', ratePercent: '20.000' }] },
      '/ledger/accounts': { data: [{ id: 'a1', name: 'Client billing', type: 'revenue', code: '4000' }, { id: 'a2', name: 'Old', type: 'revenue', archived: true }, { id: 'a3', name: 'Bank', type: 'asset' }] },
      '/settings/workspace': { defaultCurrency: 'UAH', invoiceSettings: { paymentAccounts: [{ id: 'b1', name: 'Mono', currency: 'UAH', details: 'IBAN' }] } },
    });
    expect(await call('get_invoice_options')).toEqual({
      taxRates: [{ id: 't1', name: 'VAT', ratePercent: 20 }], categories: [{ id: 'a1', name: 'Client billing', default: true }],
      paymentAccounts: [{ id: 'b1', name: 'Mono', currency: 'UAH' }], defaultCurrency: 'UAH',
    });
  });
});

describe('writing invoices', () => {
  it('each tool calls the endpoint its screen calls', async () => {
    const { call, calls } = await connect({ '/invoices/inv1': INVOICE, '/invoices/inv1/cancel': INVOICE, '/payments/pay1': INVOICE.payments[0] });
    const items = [{ description: 'Work', quantity: 1, unitPrice: 10 }];
    await call('create_invoice', { companyId: 'c1', currency: 'USD', issueDate: '2026-12-01', items, categoryId: 'acc1', projectId: 'p1' });
    await call('update_invoice', { invoiceId: 'inv1', remindersPaused: true, projectId: null, categoryId: null });
    await call('duplicate_invoice', { invoiceId: 'inv1' });
    await call('cancel_invoice', { invoiceId: 'inv1' });
    await call('delete_invoice', { invoiceId: 'inv1' });
    await call('create_credit_note', { invoiceId: 'inv1', amount: 5, reason: 'Discount', date: '2026-12-02' });
    await call('delete_credit_note', { creditNoteId: 'cn1' });
    expect(await call('update_payment', { paymentId: 'pay1', amount: 25, received: null })).toMatchObject({ id: 'pay1', amount: 30 });
    await call('delete_payment', { paymentId: 'pay1' });
    await call('record_payment', { invoiceId: 'inv1', amount: 10, currency: 'USD', date: '2026-12-02', received: { amount: 410, currency: 'UAH' }, notes: 'x' });
    expect(calls).toEqual([
      ['post', '/invoices', { companyId: 'c1', currency: 'USD', issueDate: '2026-12-01', items, incomeAccountId: 'acc1', projectId: 'p1' }],
      ['patch', '/invoices/inv1', { remindersPaused: true, projectId: null, incomeAccountId: null }],
      ['post', '/invoices/inv1/duplicate', undefined],
      ['post', '/invoices/inv1/cancel', undefined],
      ['delete', '/invoices/inv1'],
      ['post', '/invoices/inv1/credit-notes', { amount: 5, reason: 'Discount', date: '2026-12-02' }],
      ['delete', '/credit-notes/cn1'],
      ['patch', '/payments/pay1', { amount: 25, received: null }],
      ['delete', '/payments/pay1'],
      ['post', '/invoices/inv1/payments', { amount: 10, currency: 'USD', date: '2026-12-02', received: { amount: 410, currency: 'UAH' }, notes: 'x', method: 'bank' }],
    ]);
  });

  it('asks for a currency and a real date instead of guessing', async () => {
    const { raw, calls } = await connect();
    const items = [{ description: 'Work', quantity: 1, unitPrice: 10 }];
    expect((await raw('create_invoice', { companyId: 'c1', issueDate: '2026-12-01', items })).isError).toBe(true);
    expect((await raw('create_credit_note', { invoiceId: 'inv1', amount: 5, reason: 'x', date: 'today' })).isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('says what takes something back for good, and points a wrong payment at its correction', async () => {
    for (const name of ['cancel_invoice', 'delete_invoice', 'create_credit_note', 'delete_credit_note', 'delete_payment'] as const) expect(MCP_TOOLS[name].kind, name).toBe('destructive');
    for (const name of ['create_invoice', 'update_invoice', 'duplicate_invoice', 'update_payment'] as const) expect(MCP_TOOLS[name].kind, name).toBe('write');
    const { tools } = await (await connect()).client.listTools();
    const text = (name: string) => tools.find((t) => t.name === name)!.description!;
    expect(text('delete_payment')).toContain('update_payment');
    expect(text('create_credit_note')).toContain('update_payment');
    expect(text('delete_invoice')).toContain('cancel_invoice');
    expect(text('update_invoice')).toMatch(/only on a draft/);
    expect(text('update_invoice')).toMatch(/customFields merge by key/);
    expect(text('list_invoices')).toMatch(/never add up different currencies/);
  });
});
