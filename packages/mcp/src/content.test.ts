/**
 * The content brand tools (plan 2026-11-30-001, U1): list_brands and
 * get_brand read the card an agent follows, update_brand sends changes, not
 * a whole card, against the version it just read, and runs at once from an
 * agent as from a person (KD8 revised): no proposal, under any policy.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, mcpToolNeedsApproval } from '@ordi/shared';
import { buildServer, type BuildServerOptions, type ProposedCall } from './server';
import { OrdiClient } from './client';
import { brandPatch } from './content';

const BRAND_ID = '01JBRAND000000000000000001';
type Call = { method: string; path: string; body?: unknown };

function brand(overrides: Record<string, unknown> = {}) {
  return {
    id: BRAND_ID, name: 'Solovei', color: '#1f6feb', version: 4, position: 0,
    project: { id: 'p-1', key: 'SOL', name: 'Solovei' },
    accounts: [
      { id: 'a-1', brandId: BRAND_ID, network: { id: 'cnet_x', kind: 'x', name: 'X', charLimit: 280 }, handle: '@solovei', url: null, kind: 'page', position: 0, archived: false },
      { id: 'a-2', brandId: BRAND_ID, network: { id: 'cnet_x', kind: 'x', name: 'X', charLimit: 280 }, handle: '@old', url: null, kind: 'page', position: 1, archived: true },
    ],
    rubrics: [
      { id: 'r-1', brandId: BRAND_ID, name: 'Analytics', targetShare: 40, color: '#111111', position: 0, archived: false },
      { id: 'r-2', brandId: BRAND_ID, name: 'Cases', targetShare: 35, color: '#222222', position: 1, archived: false },
      { id: 'r-3', brandId: BRAND_ID, name: 'Old', targetShare: 50, color: '#333333', position: 2, archived: true },
    ],
    card: {
      language: 'uk', positioning: 'Call analytics', audience: 'Sales leads', tone: 'Calm',
      bannedTopics: ['politics'], bannedWords: ['revolutionary'], bannedSymbols: ['—'], neverMention: ['the 2023 pivot'],
      numberRules: 'Round to tens', facts: [
        { id: 'f-1', text: '40 clients', sourceUrl: null, confirmed: false },
        { id: 'f-2', text: 'Founded 2022', sourceUrl: 'https://solovei.ai/about', confirmed: true },
      ],
    },
    updatedAt: '2026-11-30T10:00:00.000Z',
    ...overrides,
  };
}

function fake(current = brand()) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const calls: Call[] = [];
  api.get = async <T>(path: string): Promise<T> => {
    calls.push({ method: 'GET', path });
    if (path === '/content/brands') return { data: [current, brand({ id: '01JBRAND000000000000000002', name: 'Ordi', project: { id: 'p-2', key: 'ORD', name: 'Ordi' } })] } as T;
    if (path === `/content/brands/${BRAND_ID}`) return current as T;
    throw new Error(`unexpected GET ${path}`);
  };
  api.patch = async <T>(path: string, body?: unknown): Promise<T> => {
    calls.push({ method: 'PATCH', path, body });
    const { version: _v, ...rest } = body as Record<string, unknown>;
    return { ...current, version: current.version + 1, card: { ...current.card, ...rest } } as T;
  };
  return { api, calls };
}

async function connect(api: OrdiClient, options: BuildServerOptions = {}) {
  const server = buildServer(api, options);
  const client = new Client({ name: 'test', version: '0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return client;
}

const body = (res: any) => JSON.parse(res.content[0].text);

describe('reading brands', () => {
  it('lists brands with their live accounts, filtered by project key in any case', async () => {
    const { api } = fake();
    const client = await connect(api);
    const all = body(await client.callTool({ name: 'list_brands', arguments: {} }));
    expect(all.data.map((b: any) => b.name)).toEqual(['Solovei', 'Ordi']);
    const sol = body(await client.callTool({ name: 'list_brands', arguments: { project: 'sol' } }));
    expect(sol.data).toHaveLength(1);
    expect(sol.data[0]).toMatchObject({ name: 'Solovei', project: { key: 'SOL' }, language: 'uk' });
    expect(sol.data[0].accounts.map((a: any) => a.handle)).toEqual(['@solovei']);
    expect(sol.data[0]).not.toHaveProperty('card');
  });

  it('gets the card by name, marks unconfirmed facts, and sums the live rubric targets', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const b = body(await client.callTool({ name: 'get_brand', arguments: { brand: 'solovei' } }));
    expect(calls).toEqual([{ method: 'GET', path: '/content/brands' }]);
    expect(b.card.neverMention).toEqual(['the 2023 pivot']);
    expect(b.card.facts[0]).toMatchObject({ id: 'f-1', confirmed: false, status: expect.stringMatching(/unconfirmed: do not state as fact/) });
    expect(b.card.facts[1].status).toBe('confirmed');
    expect(b.accounts[0]).toMatchObject({ network: 'X', networkKind: 'x', charLimit: 280, profileUrl: null });
    // Only an ordi page is a `url`: an account's external profile is its profileUrl.
    expect(b.accounts[0]).not.toHaveProperty('url');
    expect(b.rubrics).toHaveLength(3);
    expect(b.rubricTargetSum).toBe(75);
  });

  it('gets a brand by id with one request, and names the visible brands when one is missing', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    await client.callTool({ name: 'get_brand', arguments: { brand: BRAND_ID } });
    expect(calls).toEqual([{ method: 'GET', path: `/content/brands/${BRAND_ID}` }]);
    const res: any = await client.callTool({ name: 'get_brand', arguments: { brand: 'Personal' } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Solovei (SOL), Ordi (ORD)');
  });

  it('asks for the id when two visible projects each have a brand of that name', async () => {
    const { api } = fake();
    api.get = async <T>(): Promise<T> => ({ data: [brand(), brand({ id: '01JBRAND000000000000000003', project: { id: 'p-3', key: 'CLI', name: 'Client' } })] } as T);
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'get_brand', arguments: { brand: 'Solovei' } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/More than one brand.*Solovei \(SOL\).*Solovei \(CLI\).*Pass the id/);
  });

  it('says so when the token reaches the brand as a guest, who never gets the card', async () => {
    const { api } = fake(brand({ card: undefined, rubrics: undefined }));
    const client = await connect(api);
    const b = body(await client.callTool({ name: 'get_brand', arguments: { brand: BRAND_ID } }));
    expect(b.card).toBeNull();
    expect(b.note).toMatch(/guest/);
    expect(b).not.toHaveProperty('rubrics');
  });
});

describe('update_brand', () => {
  it('reads the brand first and sends only the changes, with the version it read', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'update_brand', arguments: { brand: 'Solovei', tone: 'Dry', bannedWords: { add: ['AgentPass', 'REVOLUTIONARY'] } } });
    expect(res.isError, res.content[0].text).toBeFalsy();
    expect(calls.at(-1)).toEqual({
      method: 'PATCH', path: `/content/brands/${BRAND_ID}`,
      body: { tone: 'Dry', bannedWords: ['revolutionary', 'AgentPass'], version: 4 },
    });
    expect(body(res)).toMatchObject({ action: 'updated', id: BRAND_ID, url: `/content/brands/${BRAND_ID}`, version: 5 });
  });

  it('refuses a call that changes nothing', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'update_brand', arguments: { brand: 'Solovei' } });
    expect(res.isError).toBe(true);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('is a plain write: under the irreversible policy it runs at once, as an agent edits like a person', async () => {
    expect(MCP_TOOLS.update_brand.kind).toBe('write');
    expect(mcpToolNeedsApproval('update_brand')).toBe(false);
    const { api, calls } = fake();
    const proposed: ProposedCall[] = [];
    const client = await connect(api, {
      confirm: { propose: async (call) => { proposed.push(call); return { proposalId: 'p1', waitingOn: 'Roman' }; } },
    });
    const res = body(await client.callTool({ name: 'update_brand', arguments: { brand: 'Solovei', bannedWords: { add: ['AgentPass'] } } }));
    expect(res).toMatchObject({ action: 'updated', id: BRAND_ID });
    expect(proposed).toEqual([]);
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', path: `/content/brands/${BRAND_ID}`, body: { bannedWords: ['revolutionary', 'AgentPass'], version: 4 } });
  });

  it('moves the brand to another project by its key', async () => {
    const { api, calls } = fake();
    const get = api.get;
    api.get = async <T>(path: string): Promise<T> => (path === '/projects'
      ? { data: [{ id: 'p-1', key: 'SOL', name: 'Solovei' }, { id: 'p-9', key: 'MKT', name: 'Marketing' }] } as T
      : get<T>(path));
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'update_brand', arguments: { brand: 'Solovei', project: 'mkt' } });
    expect(res.isError, res.content[0].text).toBeFalsy();
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { projectId: 'p-9', version: 4 } });
  });

  it('changes nothing for a name two of the caller\'s projects share, a guest\'s brand, or a call that changes nothing', async () => {
    const proposed: ProposedCall[] = [];
    const confirm = { propose: async (call: ProposedCall) => { proposed.push(call); return { proposalId: 'p1', waitingOn: 'Roman' }; } };
    const twice = fake();
    twice.api.get = async <T>(): Promise<T> => ({ data: [brand(), brand({ id: '01JBRAND000000000000000003', project: { id: 'p-3', key: 'CLI', name: 'Client' } })] } as T);
    const ambiguous: any = await (await connect(twice.api, { confirm })).callTool({ name: 'update_brand', arguments: { brand: 'Solovei', tone: 'Dry' } });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0].text).toMatch(/More than one brand.*Pass the id/);
    const guest: any = await (await connect(fake(brand({ card: undefined })).api, { confirm })).callTool({ name: 'update_brand', arguments: { brand: BRAND_ID, tone: 'Dry' } });
    expect(guest.isError).toBe(true);
    expect(guest.content[0].text).toMatch(/guest/);
    const nothing: any = await (await connect(fake().api, { confirm })).callTool({ name: 'update_brand', arguments: { brand: BRAND_ID } });
    expect(nothing.isError).toBe(true);
    expect(proposed).toEqual([]);
  });

  it('tells the agent to read first, and no longer that a person approves the change', async () => {
    const { api } = fake();
    const client = await connect(api);
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? '']));
    expect(tools.get('update_brand')).toMatch(/get_brand first/);
    expect(tools.get('update_brand')).not.toMatch(/waits for a person|Propose/);
    expect(tools.get('get_brand')).toMatch(/before writing/);
    expect(tools.get('get_brand')).toMatch(/unconfirmed must not be stated as fact/);
  });
});

describe('brandPatch', () => {
  const current = brand();

  it('adds and removes list entries without regard to case, keeping what is there', () => {
    expect(brandPatch(current, { brand: 'x', bannedTopics: { add: ['crypto', 'POLITICS'] } }))
      .toEqual({ bannedTopics: ['politics', 'crypto'] });
    expect(brandPatch(current, { brand: 'x', bannedTopics: { remove: ['POLITICS'] } }))
      .toEqual({ bannedTopics: [] });
    expect(brandPatch(current, { brand: 'x', neverMention: { remove: ['not there'] } }))
      .toEqual({ neverMention: ['the 2023 pivot'] });
  });

  it('adds, updates and removes facts by id, keeping the others untouched', () => {
    const patch = brandPatch(current, {
      brand: 'x',
      facts: {
        update: [{ id: 'f-1', confirmed: true, sourceUrl: 'https://solovei.ai/cases' }],
        remove: ['f-2'],
        add: [{ text: '12 people on the team' }],
      },
    });
    expect(patch.facts).toEqual([
      { id: 'f-1', text: '40 clients', sourceUrl: 'https://solovei.ai/cases', confirmed: true },
      { text: '12 people on the team', sourceUrl: null, confirmed: false },
    ]);
  });

  it('refuses a fact id the brand does not have, naming the ones it has', () => {
    expect(() => brandPatch(current, { brand: 'x', facts: { remove: ['f-9'] } })).toThrow(/f-9.*f-1 \(40 clients\)/);
  });
});
