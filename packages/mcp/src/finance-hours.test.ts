/** Billing hours from an agent: the selection reaches the preview whole, and a rate tool touches only the rate it names. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS } from '@ordi/shared';
import { buildServer } from './server';
import { OrdiClient } from './client';

const PROJECT = '01JBFAKEPRJCT0000000000001';
const RATES = [
  { id: 'r1', userId: null, hourlyRate: '40.00', currency: 'USD' },
  { id: 'r2', userId: 'u1', userName: 'Ann', hourlyRate: '55.50', currency: 'EUR' },
];

async function connect() {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const calls: unknown[][] = [];
  api.get = async (path: string) => {
    if (path.startsWith('/projects')) return { data: [{ id: PROJECT, key: 'CNT' }] } as any;
    if (path.startsWith('/time/rates?')) return { data: RATES, unrated: { hours: 12, pricedHours: 12, rates: [] } } as any;
    calls.push(['get', path]);
    return { data: [] } as any;
  };
  api.post = async (path: string, body?: unknown) => { calls.push(['post', path, body]); return { entries: 1 } as any; };
  api.del = async (path: string) => { calls.push(['del', path]); return {} as any; };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    return JSON.parse((res.content as any)[0].text);
  };
  return { call, calls };
}

describe('preview_invoice_from_time', () => {
  it('sends the whole selection as a read', async () => {
    const { call, calls } = await connect();
    await call('preview_invoice_from_time', { companyId: 'c1', from: '2026-10-01', to: '2026-10-31', projectIds: ['p1', 'p2'], grouping: 'user', currency: 'EUR', includeUnrated: true });
    const [[method, path]] = calls as [[string, string]];
    expect(method).toBe('get');
    expect(path.split('?')[0]).toBe('/invoices/from-time/preview');
    expect(Object.fromEntries(new URLSearchParams(path.split('?')[1]))).toEqual({
      companyId: 'c1', from: '2026-10-01', to: '2026-10-31', projectIds: 'p1,p2', grouping: 'user', currency: 'EUR', includeUnrated: 'true',
    });
    expect(MCP_TOOLS.preview_invoice_from_time.kind).toBe('read');
  });
});

describe('set_person_rate', () => {
  it('sets the person’s own rate, and lets the API pick the currency when none is given', async () => {
    const { call, calls } = await connect();
    expect(await call('set_person_rate', { project: 'CNT', userId: 'u1', hourlyRate: 55.5 })).toEqual({ projectId: PROJECT, userId: 'u1', rate: { hourlyRate: 55.5, currency: 'EUR' } });
    await call('set_person_rate', { project: 'CNT', userId: 'u1', hourlyRate: 60, currency: 'usd' });
    expect(calls).toEqual([
      ['post', '/time/rates', { projectId: PROJECT, userId: 'u1', hourlyRate: 55.5 }],
      ['post', '/time/rates', { projectId: PROJECT, userId: 'u1', hourlyRate: 60, currency: 'USD' }],
    ]);
  });

  it('removes only that person’s rate, and nothing when there is none', async () => {
    const { call, calls } = await connect();
    await call('set_person_rate', { project: 'CNT', userId: 'u1', hourlyRate: null });
    await call('set_person_rate', { project: 'CNT', userId: 'u9', hourlyRate: null });
    expect(calls).toEqual([['del', '/time/rates/r2']]);
  });
});

describe('hours without a rate', () => {
  it('get_project_rates counts them, and apply_rate_to_unbilled_time prices them', async () => {
    const { call, calls } = await connect();
    expect(await call('get_project_rates', { project: 'CNT' })).toMatchObject({ people: [{ userId: 'u1', name: 'Ann' }], unbilledHoursWithoutRate: 12 });
    await call('apply_rate_to_unbilled_time', { project: 'CNT' });
    expect(calls).toEqual([['post', '/time/rates/apply', { projectId: PROJECT }]]);
  });

  it('list_projects_without_rate reads the list', async () => {
    const { call, calls } = await connect();
    expect(await call('list_projects_without_rate')).toEqual({ projects: [] });
    expect(calls).toEqual([['get', '/time/rates/missing']]);
  });
});
