/** The quote tools send what the quote page sends, and never drop a tax or a custom field the caller did not mention. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS } from '@ordi/shared';
import { buildServer } from './server';
import { OrdiApiError, OrdiClient } from './client';

const quote = (items: { description: string; quantity: string; unitPrice: string; taxRateId: string | null }[], over = {}) => ({
  id: 'q1', number: 'Q-1', status: 'draft', version: 4, currency: 'EUR', total: '120.00', publicToken: 'secret', publicUrl: null,
  convertedInvoiceId: null, createdBy: 'u1', customFields: { source: 'ads' }, items, ...over,
});
const TAXED = quote([{ description: 'Design', quantity: '1', unitPrice: '100.00', taxRateId: 'vat20' }]);
const MIXED = quote([...TAXED.items, { description: 'Hosting', quantity: '1', unitPrice: '10.00', taxRateId: null }]);
const RATES = { data: [{ id: 'vat20', name: 'VAT', ratePercent: '20' }, { id: 'vat7', name: 'Reduced', ratePercent: '7.000' }] };

async function connect(answers: Record<string, unknown> = {}) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const reads: string[] = [];
  const writes: [string, string, unknown][] = [];
  const answer = (path: string) => (answers[path] ?? (path === '/tax-rates' ? RATES : { id: 'new1', version: 5 })) as any;
  api.get = async (path: string) => { reads.push(path); return answer(path); };
  for (const method of ['post', 'patch', 'del'] as const) api[method] = async (path: string, body?: unknown) => {
    writes.push([method, path, body]);
    const said = answer(path);
    if (said instanceof Error) throw said;
    return said;
  };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res: any = await client.callTool({ name, arguments: args });
    return res.isError ? { error: res.content[0].text as string } : JSON.parse(res.content[0].text);
  };
  return { call, reads, writes, client };
}

describe('reading quotes', () => {
  it('lists with the filters given and a link to each', async () => {
    const { call, reads } = await connect({ '/quotes?status=sent&companyId=c1&limit=5&q=Q-1': { data: [{ ...TAXED, companyName: 'Acme', convertedInvoiceId: 'i1' }], nextCursor: 'n' } });
    const res = await call('list_quotes', { status: 'sent', companyId: 'c1', limit: 5, number: 'Q-1' });
    expect(reads).toEqual(['/quotes?status=sent&companyId=c1&limit=5&q=Q-1']);
    expect(res).toMatchObject({ nextCursor: 'n', data: [{ id: 'q1', companyName: 'Acme', invoiceId: 'i1', url: '/finance/quotes/q1' }] });
  });

  it('reads one with its version, without the bare token, and the email only when asked', async () => {
    const { call, reads } = await connect({ '/quotes/q1': TAXED, '/quotes/q1/send-preview': { to: 'a@b.test', senders: [] } });
    const res = await call('get_quote', { quoteId: 'q1' });
    expect(res).toMatchObject({ version: 4, url: '/finance/quotes/q1' });
    expect(res).not.toHaveProperty('publicToken');
    expect(reads).toEqual(['/quotes/q1']);
    expect((await call('get_quote', { quoteId: 'q1', emailPreview: true })).email).toEqual({ to: 'a@b.test', senders: [] });
  });
});

describe('how a quote was accepted', () => {
  it('comes with the quote', async () => {
    const accepted = { acceptedAt: '2026-12-24T12:05:00.000Z', acceptedHow: 'code', acceptedEmail: 'anna@client.test', acceptedVersion: 3 };
    const { call } = await connect({ '/quotes/q1': { ...TAXED, status: 'accepted', ...accepted } });
    expect(await call('get_quote', { quoteId: 'q1' })).toMatchObject(accepted);
  });
});

describe('change orders', () => {
  const DRAFT = {
    project: { id: '01HV0000000000000000000001', name: 'Clinic site', targetDate: '2027-01-15' }, company: { id: 'c1' }, request: null, description: '', tasks: [],
    currency: 'EUR', rate: 80, otherRate: { rate: 90, currency: 'USD' }, taxRateId: 'vat20', language: 'uk',
  };
  const P = DRAFT.project.id;
  const answers = { [`/quotes/change-draft?projectId=${P}&requestId=r1`]: DRAFT, [`/quotes/change-draft?projectId=${P}`]: DRAFT };
  const created = (writes: [string, string, unknown][]) => writes.at(-1)![2] as Record<string, any>;

  it('starts from the project: its client, currency, tax and language, and hours at its rate', async () => {
    const { call, writes } = await connect(answers);
    const res = await call('create_change_order', { project: P, requestId: 'r1', description: 'Price page\nOne page with your prices.', hours: 12, deadlineDays: 5 });
    expect(res).toEqual({ id: 'new1', price: 960, currency: 'EUR', url: '/finance/quotes/new1' });
    expect(created(writes)).toMatchObject({
      kind: 'change_order', projectId: P, companyId: 'c1', requestId: 'r1', currency: 'EUR', language: 'uk', hours: 12, deadlineDays: 5,
      tasks: [{ title: 'Price page', hours: 12 }], items: [{ description: 'Price page\nOne page with your prices.', quantity: 1, unitPrice: 960, taxRateId: 'vat20' }],
    });
    // Whether the client reads the hours is said by a person.
    expect(created(writes)).not.toHaveProperty('showHours');
  });

  it('says which version of the request it was read from: the one named, else the one it starts from', async () => {
    const { call, writes } = await connect({ [`/quotes/change-draft?projectId=${P}&requestId=r1`]: { ...DRAFT, request: { id: 'r1', version: 7 } }, [`/quotes/change-draft?projectId=${P}`]: DRAFT });
    const change = { project: P, description: 'Reviews', price: 100 };
    await call('create_change_order', { ...change, requestId: 'r1' });
    expect(created(writes)).toMatchObject({ requestId: 'r1', requestVersion: 7 });
    await call('create_change_order', { ...change, requestId: 'r1', expectedVersion: 5 });
    expect(created(writes)).toMatchObject({ requestVersion: 5 });
    expect(created(writes)).not.toHaveProperty('expectedVersion');
    await call('create_change_order', change);
    expect(created(writes)).toMatchObject({ requestId: null, requestVersion: undefined });
  });

  it('a colleague decided about the request meanwhile: says so, and how to go on', async () => {
    const { call } = await connect({ ...answers, '/quotes': new OrdiApiError(409, 'version_conflict', 'The client\'s request was declined since you read it', { version: 8, status: 'declined' }) });
    expect((await call('create_change_order', { project: P, requestId: 'r1', expectedVersion: 7, description: 'Reviews', price: 1 })).error)
      .toBe('[conflict] The client\'s request was declined since you read it. Read it again with list_client_requests and tell the person. If they still want the change order, pass its version as expectedVersion.');
  });

  it('takes the price it is given, and asks for one it cannot count', async () => {
    const { call, writes } = await connect(answers);
    await call('create_change_order', { project: P, description: 'Reviews', price: 0, taxRate: null });
    expect(created(writes).items).toEqual([{ description: 'Reviews', quantity: 1, unitPrice: 0, taxRateId: null }]);
    writes.length = 0;
    expect((await call('create_change_order', { project: P, description: 'Reviews' })).error).toMatch(/Pass price: there are no hours/);
    expect((await call('create_change_order', { project: P, description: 'Reviews', hours: 3, currency: 'UAH' })).error).toMatch(/no hourly rate in UAH/);
    expect(writes).toEqual([]);
  });

  it('are listed only when asked for, each with its kind', async () => {
    const { call, reads } = await connect({ '/quotes?kind=change_order&projectId=p1': { data: [{ ...TAXED, kind: 'change_order' }] } });
    expect((await call('list_quotes', { kind: 'change_order', projectId: 'p1' })).data[0]).toMatchObject({ id: 'q1', kind: 'change_order' });
    await call('list_quotes', {});
    expect(reads.at(-1)).toBe('/quotes');
  });
});

describe('create_quote', () => {
  it('takes currency, validity, project, discount and a tax rate by name', async () => {
    const { call, writes } = await connect();
    const res = await call('create_quote', {
      companyId: 'c1', issueDate: '2026-12-01', currency: 'EUR', validUntil: '2027-01-31', projectId: 'p1', discountType: 'percent', discountValue: 10, taxRate: 'vat',
      items: [{ description: 'Design', quantity: 1, unitPrice: 100 }, { description: 'Book', quantity: 1, unitPrice: 5, taxRate: 'vat7' }, { description: 'Stamps', quantity: 1, unitPrice: 2, taxRate: null }],
    });
    expect(res).toEqual({ id: 'new1', url: '/finance/quotes/new1' });
    expect(writes).toEqual([['post', '/quotes', {
      companyId: 'c1', issueDate: '2026-12-01', currency: 'EUR', validUntil: '2027-01-31', projectId: 'p1', discountType: 'percent', discountValue: 10,
      items: [
        { description: 'Design', quantity: 1, unitPrice: 100, taxRateId: 'vat20' },
        { description: 'Book', quantity: 1, unitPrice: 5, taxRateId: 'vat7' },
        { description: 'Stamps', quantity: 1, unitPrice: 2, taxRateId: null },
      ],
    }]]);
  });

  it('an unknown tax rate names the ones there are, and nothing is created', async () => {
    const { call, writes } = await connect();
    const refused = await call('create_quote', { companyId: 'c1', issueDate: '2026-12-01', taxRate: 'GST', items: [{ description: 'x', quantity: 1, unitPrice: 1 }] });
    expect(refused.error).toContain('No tax rate is called "GST". Tax rates: VAT (20%, id vat20), Reduced (7%, id vat7)');
    expect(writes).toEqual([]);
  });
});

describe('update_quote', () => {
  it('sends only what is passed, and reads nothing first for a plain field', async () => {
    const { call, reads, writes } = await connect({ '/quotes/q1': TAXED });
    await call('update_quote', { quoteId: 'q1', validUntil: null, version: 4 });
    expect(reads).toEqual([]);
    expect(writes).toEqual([['patch', '/quotes/q1', { validUntil: null, version: 4 }]]);
  });

  it('keeps the shared tax rate on new lines and the other custom fields', async () => {
    const { call, writes } = await connect({ '/quotes/q1': TAXED });
    await call('update_quote', { quoteId: 'q1', customFields: { po: '7' }, items: [{ description: 'Build', quantity: 2, unitPrice: 50 }] });
    expect(writes).toEqual([['patch', '/quotes/q1', {
      version: 4, customFields: { source: 'ads', po: '7' }, items: [{ description: 'Build', quantity: 2, unitPrice: 50, taxRateId: 'vat20' }],
    }]]);
  });

  it('a tax rate alone goes onto the lines there are', async () => {
    const { call, writes } = await connect({ '/quotes/q1': TAXED });
    await call('update_quote', { quoteId: 'q1', taxRate: null });
    expect((writes[0]![2] as any).items).toEqual([{ description: 'Design', quantity: 1, unitPrice: 100, taxRateId: null }]);
  });

  it('with mixed rates, asks which one instead of guessing', async () => {
    const { call, writes } = await connect({ '/quotes/q1': MIXED });
    const res = await call('update_quote', { quoteId: 'q1', items: [{ description: 'Build', quantity: 1, unitPrice: 1 }] });
    expect(res.error).toContain('different tax rates');
    expect(writes).toEqual([]);
  });
});

describe('acting on a quote', () => {
  it('calls the endpoint each button calls', async () => {
    const { call, writes } = await connect({ '/quotes/q1/send': TAXED, '/quotes/q1/mark-sent': TAXED, '/quotes/q1/mark-accepted': TAXED, '/quotes/q1/convert': { id: 'i9' }, '/quotes/q1': { ok: true } });
    await call('send_quote', { quoteId: 'q1', to: 'cfo@acme.test', message: 'Hello' });
    await call('mark_quote_sent', { quoteId: 'q1' });
    await call('mark_quote_accepted', { quoteId: 'q1', note: 'by phone' });
    expect(await call('convert_quote_to_invoice', { quoteId: 'q1' })).toEqual({ invoiceId: 'i9', url: '/finance/invoices/i9' });
    expect(await call('delete_quote', { quoteId: 'q1' })).toEqual({ ok: true });
    expect(writes.map(([m, path]) => `${m} ${path}`)).toEqual(['post /quotes/q1/send', 'post /quotes/q1/mark-sent', 'post /quotes/q1/mark-accepted', 'post /quotes/q1/convert', 'del /quotes/q1']);
    expect(writes[0]![2]).toEqual({ to: 'cfo@acme.test', body: 'Hello' });
    expect(writes[2]![2]).toEqual({ note: 'by phone' });
  });

  it('says what cannot be undone, and only those wait for approval', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const said = (name: string) => tools.find((t) => t.name === name)!.description!;
    expect(said('send_quote')).toMatch(/cannot be recalled/);
    expect(said('mark_quote_sent')).toMatch(/without emailing/);
    expect(said('mark_quote_accepted')).toMatch(/recorded by you, .* cannot be undone/);
    expect(said('convert_quote_to_invoice')).toMatch(/Nothing is sent/);
    const kinds = Object.entries(MCP_TOOLS).filter(([name]) => name.includes('quote')).map(([name, m]) => [name, m.kind]);
    expect(Object.fromEntries(kinds)).toEqual({
      list_quotes: 'read', get_quote: 'read', create_quote: 'write', update_quote: 'write',
      send_quote: 'destructive', mark_quote_sent: 'destructive', mark_quote_accepted: 'destructive', convert_quote_to_invoice: 'destructive', delete_quote: 'destructive',
    });
  });
});
