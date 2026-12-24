/** The finance tools send what the Finance screens send, and answer in the words the tool's arguments use. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './server';
import { OrdiClient } from './client';

async function connect(answers: Record<string, unknown>) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const writes: [string, string, unknown][] = [];
  const answer = (path: string) => answers[path] as any;
  api.get = async (path: string) => answer(path);
  for (const method of ['post', 'patch'] as const) api[method] = async (path: string, body?: unknown) => { writes.push([method, path, body]); return answer(path); };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(((await client.callTool({ name, arguments: args })).content as any)[0].text);
  return { call, writes };
}

describe('document numbering', () => {
  const SEQUENCES = { '/number-sequences': { data: [
    { docType: 'invoice', pattern: 'INV-{YYYY}-{seq:4}', resetPeriod: 'year', nextValue: 13, nextNumber: 'INV-2026-0013' },
    { docType: 'quote', pattern: 'Q{seq}', resetPeriod: 'none', nextValue: 2, nextNumber: 'Q2' },
  ] } };

  it('reads both documents, and changes only what the call names', async () => {
    const { call, writes } = await connect(SEQUENCES);
    expect((await call('get_document_numbering')).numbering[1]).toEqual({ document: 'quote', pattern: 'Q{seq}', restartsYearly: false, nextCount: 2, nextNumber: 'Q2' });
    expect(await call('set_document_numbering', { document: 'quote', nextCount: 40 })).toMatchObject({ document: 'quote' });
    await call('set_document_numbering', { document: 'invoice', pattern: 'A-{seq}', restartsYearly: false });
    expect(writes).toEqual([
      ['patch', '/number-sequences', { docType: 'quote', pattern: 'Q{seq}', resetPeriod: 'none', nextValue: 40 }],
      ['patch', '/number-sequences', { docType: 'invoice', pattern: 'A-{seq}', resetPeriod: 'none' }],
    ]);
  });
});
