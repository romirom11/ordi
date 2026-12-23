/** Billing hours from an agent: the currency reaches the API, and its refusal comes back in words the model can act on. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './server';
import { OrdiClient, OrdiApiError } from './client';

const HOURS = { companyId: '01JBFAKECMPNY0000000000001', projectIds: ['01JBFAKEPRJCT0000000000001'], from: '2026-10-01', to: '2026-10-31' };

async function connect() {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const posts: [string, any][] = [];
  api.post = async <T>(path: string, body?: any): Promise<T> => {
    posts.push([path, body]);
    if (!body.currency) throw new OrdiApiError(422, 'domain_error', 'These hours are billed in EUR and USD. Choose one currency: each gets an invoice of its own', { code: 'several_currencies', amounts: { EUR: 100, USD: 50 } });
    return { id: 'inv' } as T;
  };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(serverTransport);
  await client.connect(clientTransport);
  return { client, posts };
}

describe('create_invoice_from_time', () => {
  it('passes the chosen currency on, and groups by task unless told otherwise', async () => {
    const { client, posts } = await connect();
    await client.callTool({ name: 'create_invoice_from_time', arguments: { ...HOURS, currency: 'EUR' } });
    expect(posts).toEqual([['/invoices/from-time', { ...HOURS, currency: 'EUR', grouping: 'task' }]]);
  });

  it('hours in several currencies come back as a refusal that names them', async () => {
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'create_invoice_from_time', arguments: HOURS });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('EUR and USD');
  });
});
