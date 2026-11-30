/**
 * The idea bank and rubric balance tools (content plan 2026-11-30-001, U5,
 * R27), against a fake API: names in, ids out; the balance says which
 * rubrics to plan for; idea_to_content scopes the account to the idea's
 * brand and puts a refusal in words an agent acts on.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, mcpToolNeedsApproval } from '@ordi/shared';
import { buildServer } from './server';
import { OrdiApiError, OrdiClient } from './client';
import { balanceOut } from './content';

const BRAND = '01JBRAND000000000000000001';
const OTHER_BRAND = '01JBRAND000000000000000002';
const GUEST_BRAND = '01JBRAND000000000000000003';
const IDEA = '01JIDEA0000000000000000001';
type Call = { method: string; path: string; body?: any };

const xNet = { id: 'cnet_x', kind: 'x', name: 'X', charLimit: 280 };

const brands = [
  {
    id: BRAND, name: 'Ordi', version: 1, project: { id: 'p-1', key: 'ORD', name: 'Ordi' },
    accounts: [
      { id: 'acc-x', handle: '@ordi_one', network: xNet, archived: false },
      { id: 'acc-x2', handle: '@ordi_two', network: xNet, archived: false },
    ],
    rubrics: [{ id: 'rub-1', name: 'Product', archived: false }, { id: 'rub-2', name: 'Cases', archived: false }],
    card: {},
  },
  {
    id: OTHER_BRAND, name: 'Solovei', version: 1, project: { id: 'p-2', key: 'SOL', name: 'Solovei' },
    accounts: [{ id: 'acc-sol', handle: '@ordi_two', network: xNet, archived: false }],
    rubrics: [{ id: 'rub-9', name: 'Product', archived: false }],
    card: {},
  },
  // Reached as a guest: no card, no rubrics.
  { id: GUEST_BRAND, name: 'Client', version: 1, project: { id: 'p-3', key: 'CLI', name: 'Client' }, accounts: [] },
];

function idea(overrides: Record<string, any> = {}) {
  return {
    id: IDEA, version: 2, brand: { id: BRAND, name: 'Ordi' }, rubric: { id: 'rub-1', name: 'Product' },
    topic: 'Agents that plan', description: 'Start from the calendar', sourceUrl: 'https://example.com/a',
    priority: 'high', status: 'new', proposedBy: { id: 'u-1', name: 'Writer', actorType: 'agent' }, contentItem: null,
    ...overrides,
  };
}

const item = {
  id: '01JITEM0000000000000000001', version: 1, status: 'draft', brand: { id: BRAND, name: 'Ordi' },
  account: { id: 'acc-x', handle: '@ordi_one', network: xNet }, type: 'post', publishAt: null, timezone: 'Europe/Kyiv',
  topic: 'Agents that plan', parts: [{ body: 'Start from the calendar' }], warnings: [],
};

const balance = {
  brand: { id: BRAND, name: 'Ordi' }, from: '2026-12-01T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z',
  threshold: 10, statuses: ['draft', 'in_review', 'approved', 'published'], total: 10, targetSum: 90,
  rubrics: [
    { id: 'rub-1', name: 'Product', color: '#000', targetShare: 40, count: 7, share: 70, drift: 30, drifting: true },
    { id: 'rub-2', name: 'Cases', color: '#000', targetShare: 30, count: 1, share: 10, drift: -20, drifting: true },
    { id: 'rub-3', name: 'Team', color: '#000', targetShare: 20, count: 1, share: 10, drift: -10, drifting: false },
    { id: 'rub-4', name: 'Misc', color: '#000', targetShare: null, count: 0, share: 0, drift: null, drifting: false },
  ],
  archivedRubrics: { count: 0, share: 0 },
  withoutRubric: { count: 1, share: 10, items: [{ id: 'it-9', topic: 'No rubric', status: 'draft', publishAt: '2026-12-02T09:00:00.000Z', account: '@ordi_one' }] },
};

type Handler = (call: Call) => unknown;

function fake(routes: Record<string, Handler> = {}) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const calls: Call[] = [];
  const handle = (call: Call) => {
    calls.push(call);
    const key = `${call.method} ${call.path.split('?')[0]}`;
    if (routes[key]) return routes[key]!(call);
    if (key === 'GET /content/brands') return { data: brands };
    if (key === 'GET /content/ideas') return { data: [idea()] };
    if (key === `GET /content/ideas/${IDEA}`) return idea();
    if (key === 'POST /content/ideas') return idea({ ...call.body, id: 'new-idea', version: 1 });
    if (key === `POST /content/ideas/${IDEA}/to-content`) return { idea: idea({ status: 'taken', version: 3 }), item };
    if (key === `GET /content/brands/${BRAND}/rubric-balance`) return balance;
    throw new Error(`unexpected ${key}`);
  };
  api.get = async <T>(path: string): Promise<T> => handle({ method: 'GET', path }) as T;
  api.post = async <T>(path: string, body?: unknown): Promise<T> => handle({ method: 'POST', path, body }) as T;
  api.patch = async <T>(path: string, body?: unknown): Promise<T> => handle({ method: 'PATCH', path, body }) as T;
  return { api, calls };
}

async function connect(api: OrdiClient) {
  const server = buildServer(api);
  const client = new Client({ name: 'test', version: '0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return client;
}

const body = (res: any) => JSON.parse(res.content[0].text);
const query = (path: string) => new URLSearchParams(path.split('?')[1] ?? '');

describe('the catalog', () => {
  const NEW = ['list_ideas', 'create_idea', 'idea_to_content', 'get_rubric_balance'];

  it('lists every idea and balance tool with its title and kind', async () => {
    const tools = (await (await connect(fake().api)).listTools()).tools;
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of NEW) expect(byName.has(name), name).toBe(true);
    expect(byName.get('list_ideas')?.annotations).toMatchObject({ title: 'List content ideas', readOnlyHint: true, destructiveHint: false });
    expect(byName.get('get_rubric_balance')?.annotations).toMatchObject({ title: 'Get a brand\'s rubric balance', readOnlyHint: true });
    expect(byName.get('create_idea')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('idea_to_content')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(MCP_TOOLS.idea_to_content.kind).toBe('write');
  });

  it('runs none of them past a person: an idea and a draft are a person\'s to review later', () => {
    for (const name of NEW) expect(mcpToolNeedsApproval(name), name).toBe(false);
  });

  it('tells an agent to read the balance when it plans a period, and to write for the rubrics under target', async () => {
    const desc = new Map((await (await connect(fake().api)).listTools()).tools.map((t) => [t.name, t.description ?? '']));
    for (const name of ['list_ideas', 'create_idea', 'idea_to_content']) {
      expect(desc.get(name), name).toMatch(/When you plan a period, read get_rubric_balance for it first and write for the rubrics furthest under their target/);
    }
    expect(desc.get('get_rubric_balance')).toMatch(/before you plan publications/);
    expect(desc.get('get_rubric_balance')).toMatch(/pick topics and ideas .* from those first/);
    expect(desc.get('get_rubric_balance')).toMatch(/ideas are not counted/);
  });
});

describe('list_ideas', () => {
  it('lists the open ideas by default, and resolves the brand and rubric by name', async () => {
    const { api, calls } = fake();
    const res = body(await (await connect(api)).callTool({ name: 'list_ideas', arguments: { brand: 'ordi', rubric: 'cases', text: 'agents' } }));
    const get = calls.find((c) => c.path.startsWith('/content/ideas'))!;
    expect(Object.fromEntries(query(get.path))).toEqual({ brandId: BRAND, rubricId: 'rub-2', status: 'new', q: 'agents', limit: '51' });
    expect(res.data).toEqual([{
      id: IDEA, url: `/content/ideas?idea=${IDEA}`, version: 2, brand: 'Ordi', rubric: 'Product', topic: 'Agents that plan', description: 'Start from the calendar',
      sourceUrl: 'https://example.com/a', priority: 'high', status: 'new', proposedBy: 'Writer',
    }]);
  });

  it('asks for a brand when a rubric name is on two, and names the publication a taken idea became', async () => {
    const { api } = fake({ 'GET /content/ideas': () => ({ data: [idea({ status: 'taken', contentItem: { id: 'it-1', status: 'draft' } })] }) });
    const client = await connect(api);
    const refused = await client.callTool({ name: 'list_ideas', arguments: { rubric: 'Product' } });
    expect(refused.isError).toBe(true);
    expect((refused as any).content[0].text).toMatch(/More than one brand has a rubric "Product": Ordi, Solovei/);
    const res = body(await client.callTool({ name: 'list_ideas', arguments: { status: ['taken'] } }));
    expect(res.data[0].publication).toEqual({ id: 'it-1', url: '/content?item=it-1', status: 'draft' });
  });

  it('says when there is more than the limit', async () => {
    const { api } = fake({ 'GET /content/ideas': () => ({ data: [idea(), idea({ id: 'b' })] }) });
    const res = body(await (await connect(api)).callTool({ name: 'list_ideas', arguments: { limit: 1 } }));
    expect(res.data).toHaveLength(1);
    expect(res.more).toMatch(/More than 1 match/);
  });
});

describe('create_idea', () => {
  it('adds the idea to the brand named, with its rubric by name', async () => {
    const { api, calls } = fake();
    const res = body(await (await connect(api)).callTool({
      name: 'create_idea', arguments: { brand: 'Ordi', topic: ' A topic ', rubric: 'cases', priority: 'low', sourceUrl: 'https://example.com/b' },
    }));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      brandId: BRAND, topic: 'A topic', rubricId: 'rub-2', priority: 'low', sourceUrl: 'https://example.com/b',
    });
    expect(res).toMatchObject({ id: 'new-idea', url: '/content/ideas?idea=new-idea', version: 1, status: 'new' });
  });

  it('refuses a rubric the brand does not have, and a brand reached as a guest, before writing', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const noRubric = await client.callTool({ name: 'create_idea', arguments: { brand: 'Ordi', topic: 'x', rubric: 'Nope' } });
    expect((noRubric as any).content[0].text).toMatch(/Ordi has no rubric "Nope". Its rubrics: Product, Cases/);
    const asGuest = await client.callTool({ name: 'create_idea', arguments: { brand: 'Client', topic: 'x' } });
    expect((asGuest as any).content[0].text).toMatch(/guest of its project: the idea bank is not shared with guests/);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });
});

describe('idea_to_content', () => {
  it('finds the account within the idea\'s brand, reads the time in the zone given, and answers with the draft', async () => {
    const { api, calls } = fake();
    const res = body(await (await connect(api)).callTool({
      name: 'idea_to_content', arguments: { id: IDEA, version: 2, account: '@ordi_two', publishAt: '2026-12-03T10:00', timezone: 'Europe/Kyiv' },
    }));
    // @ordi_two is a handle on two brands: the idea's brand decides.
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ version: 2, accountId: 'acc-x2', publishAt: '2026-12-03T08:00:00.000Z' });
    expect(res).toMatchObject({ id: item.id, status: 'draft', account: '@ordi_one', fromIdea: { id: IDEA, status: 'taken', version: 3 }, warnings: [] });
    // The publication's page is the one to link, not the idea's.
    expect(res.url).toBe(`/content?item=${item.id}`);
    expect(res.fromIdea.url).toBe(`/content/ideas?idea=${IDEA}`);
  });

  it('lists the accounts when the brand has several and none was named', async () => {
    const { api } = fake({
      [`POST /content/ideas/${IDEA}/to-content`]: () => {
        throw new OrdiApiError(422, 'domain_rule', 'Ordi has 2 active accounts: name the one the publication goes out from', {
          field: 'accountId', accounts: [{ id: 'acc-x', handle: '@ordi_one' }, { id: 'acc-x2', handle: '@ordi_two' }],
        });
      },
    });
    const res = await (await connect(api)).callTool({ name: 'idea_to_content', arguments: { id: IDEA, version: 2 } });
    expect(res.isError).toBe(true);
    expect((res as any).content[0].text).toMatch(/name the one the publication goes out from\. Pass account: @ordi_one \(id acc-x\), @ordi_two \(id acc-x2\)/);
  });

  it('says to read the idea again when it changed or was taken meanwhile', async () => {
    const { api } = fake({
      [`POST /content/ideas/${IDEA}/to-content`]: () => { throw new OrdiApiError(409, 'version_conflict', 'The idea was changed meanwhile'); },
    });
    const res = await (await connect(api)).callTool({ name: 'idea_to_content', arguments: { id: IDEA, version: 1 } });
    expect((res as any).content[0].text).toMatch(/\[conflict\] The idea changed after you read it, or already became a publication\. Read it again with list_ideas/);
  });
});

describe('get_rubric_balance', () => {
  it('reads a whole-day period in the zone given, and says where to plan next', async () => {
    const { api, calls } = fake();
    const res = body(await (await connect(api)).callTool({
      name: 'get_rubric_balance', arguments: { brand: 'Ordi', from: '2026-12-01', to: '2026-12-07', timezone: 'Europe/Kyiv' },
    }));
    const get = calls.find((c) => c.path.includes('rubric-balance'))!;
    expect(Object.fromEntries(query(get.path))).toEqual({ from: '2026-11-30T22:00:00.000Z', to: '2026-12-07T22:00:00.000Z' });
    expect(res.rubrics.map((r: any) => [r.name, r.standing])).toEqual([
      ['Product', 'over target'], ['Cases', 'under target'], ['Team', 'on target'], ['Misc', 'no target'],
    ]);
    expect(res.underRepresented).toEqual(['Cases', 'Team']);
    expect(res.next).toMatch(/^Plan the next publications in Cases, Team: furthest under their target first/);
    expect(res.withoutRubric).toMatchObject({ count: 1, publications: [{ id: 'it-9' }] });
    expect(res.driftThreshold).toBe('10 percentage points');
    expect(res.counted).toMatch(/^10 publications by publish time/);
  });

  it('refuses a brand reached as a guest without asking the API', async () => {
    const { api, calls } = fake();
    const res = await (await connect(api)).callTool({ name: 'get_rubric_balance', arguments: { brand: 'Client', from: '2026-12-01', to: '2026-12-07' } });
    expect((res as any).content[0].text).toMatch(/the rubric balance is not shared with guests/);
    expect(calls.some((c) => c.path.includes('rubric-balance'))).toBe(false);
  });
});

describe('balanceOut', () => {
  it('opens every rubric with a target, largest first, when nothing is planned yet', () => {
    const out = balanceOut({
      ...balance, total: 0, withoutRubric: { count: 0, items: [] },
      rubrics: balance.rubrics.map((r) => ({ ...r, count: 0, share: null, drift: null, drifting: false })),
    });
    expect(out.underRepresented).toEqual(['Product', 'Cases', 'Team']);
    expect(out.rubrics.map((r) => r.standing)).toEqual(['nothing planned yet', 'nothing planned yet', 'nothing planned yet', 'no target']);
    expect(out.next).toMatch(/nothing is planned in this period yet/);
    expect(out).not.toHaveProperty('withoutRubric');
  });

  it('names no rubric when every target is met or passed', () => {
    const out = balanceOut({ ...balance, rubrics: [{ ...balance.rubrics[0], drift: 0, drifting: false }] });
    expect(out).not.toHaveProperty('underRepresented');
    expect(out.next).toMatch(/on or over it/);
  });
});
