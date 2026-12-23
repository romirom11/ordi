/**
 * Setting the content plan up over MCP (content plan KD8, revised
 * 2026-12-01), and the publication, idea and asset tools that close the gap
 * to the API (approve_content, return_content, pause_content,
 * comment_on_content, delete_content, update_idea, delete_idea,
 * update_asset, reject_asset_version, delete_asset), against a fake API:
 * names in, ids out, a url back, plain writes that never propose, and the
 * deletes proposed under the confirm policy.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, type BuildServerOptions, type ProposedCall } from './server';
import { OrdiApiError, OrdiClient } from './client';

const BRAND = '01JBRAND000000000000000001';
const PROJECT = '01JPROJ0000000000000000001';
type Call = { method: string; path: string; body?: unknown };
type Row = Record<string, any>;

const NETWORKS = [
  { id: 'cnet_x', kind: 'x', name: 'X', charLimit: 280, sizePresets: [{ label: 'Header', width: 1500, height: 500 }], position: 0, archived: false },
  { id: 'cnet_linkedin', kind: 'linkedin', name: 'LinkedIn', charLimit: 3000, sizePresets: [], position: 1, archived: false },
  { id: 'cnet_old', kind: 'other', name: 'Mastodon', charLimit: 500, sizePresets: [], position: 2, archived: true },
];

/** A small stateful API: projects, networks, one project's brands with accounts and rubrics. */
function fake() {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const calls: Call[] = [];
  let n = 0;
  const brands: Row[] = [];
  const view = (b: Row) => ({ ...b, project: { id: PROJECT, key: 'SOL', name: 'Solovei' }, accounts: b.accounts.map((a: Row) => ({ ...a, network: NETWORKS.find((x) => x.id === a.networkId) })) });
  const brandById = (id: string) => {
    const b = brands.find((x) => x.id === id);
    if (!b) throw new OrdiApiError(404, 'not_found', 'Brand not found');
    return b;
  };
  api.get = async <T>(path: string): Promise<T> => {
    calls.push({ method: 'GET', path });
    if (path === '/projects') return { data: [{ id: PROJECT, key: 'SOL', name: 'Solovei' }, { id: 'p-2', key: 'ORD', name: 'Ordi' }] } as T;
    if (path === '/content/networks?archived=1') return { data: NETWORKS } as T;
    if (path === '/content/networks') return { data: NETWORKS.filter((x) => !x.archived) } as T;
    if (path === '/content/brands') return { data: brands.map(view) } as T;
    const m = /^\/content\/brands\/([^/]+)$/.exec(path);
    if (m) return view(brandById(m[1]!)) as T;
    if (path === '/content/ideas/i-1') return { id: 'i-1', brand: { id: BRAND, name: 'Solovei' } } as T;
    throw new Error(`unexpected GET ${path}`);
  };
  api.post = async <T>(path: string, body?: unknown): Promise<T> => {
    calls.push({ method: 'POST', path, body });
    const b = body as Row;
    if (path === '/content/brands') {
      if ((b.accounts ?? []).some((a: Row) => a.handle === '@broken')) throw new OrdiApiError(422, 'domain_rule', 'The network is archived');
      const id = brands.length ? `01JBRAND00000000000000000${brands.length + 1}` : BRAND;
      const row = {
        id, version: 1, color: '#6b7280', ...b, card: { language: b.language ?? 'uk', facts: [] },
        accounts: (b.accounts ?? []).map((a: Row) => ({ id: `acc-${++n}`, brandId: id, url: null, kind: 'page', archived: false, ...a })),
        rubrics: (b.rubrics ?? []).map((r: Row) => ({ id: `rub-${++n}`, brandId: id, color: '#6b7280', archived: false, ...r })),
      };
      brands.push(row);
      return view(row) as T;
    }
    let m = /^\/content\/brands\/([^/]+)\/accounts$/.exec(path);
    if (m) {
      if (b.handle === '@broken') throw new OrdiApiError(422, 'domain_rule', 'The network is archived');
      const a = { id: `acc-${++n}`, brandId: m[1], networkId: b.networkId, handle: b.handle, url: b.url ?? null, kind: b.kind ?? 'page', archived: false };
      brandById(m[1]!).accounts.push(a);
      return { ...a, network: NETWORKS.find((x) => x.id === a.networkId) } as T;
    }
    m = /^\/content\/brands\/([^/]+)\/rubrics$/.exec(path);
    if (m) {
      const r = { id: `rub-${++n}`, brandId: m[1], name: b.name, targetShare: b.targetShare ?? null, color: b.color ?? '#6b7280', archived: false };
      brandById(m[1]!).rubrics.push(r);
      return r as T;
    }
    if (path === '/content/networks') return { id: 'cnet_new', ...b, archived: false } as T;
    if (path === '/content/items/approve-bulk') return { approved: [(b.items as Row[])[0]!.id], changed: (b.items as Row[]).slice(1).map((i) => i.id), refused: [] } as T;
    if (/\/content\/items\/[^/]+\/(return|pause|resume)$/.test(path)) {
      const action = path.split('/').at(-1);
      return { id: path.split('/')[3], version: (b.version as number) + 1, status: action === 'pause' ? 'paused' : 'draft', pausedFrom: action === 'pause' ? 'approved' : null } as T;
    }
    if (/\/content\/items\/[^/]+\/comments$/.test(path)) return { id: 'c-1' } as T;
    if (/\/content\/asset-versions\/[^/]+\/reject$/.test(path)) return { id: 'as-1', title: 'Cover', version: 3, latest: null } as T;
    throw new Error(`unexpected POST ${path}`);
  };
  api.patch = async <T>(path: string, body?: unknown): Promise<T> => {
    calls.push({ method: 'PATCH', path, body });
    const b = body as Row;
    let m = /^\/content\/accounts\/([^/]+)$/.exec(path);
    if (m) {
      const a = brands.flatMap((x) => x.accounts).find((x: Row) => x.id === m![1])!;
      Object.assign(a, { ...b, ...(b.url !== undefined ? { url: b.url } : {}) });
      return { ...a, network: NETWORKS.find((x) => x.id === a.networkId) } as T;
    }
    m = /^\/content\/rubrics\/([^/]+)$/.exec(path);
    if (m) {
      const r = brands.flatMap((x) => x.rubrics).find((x: Row) => x.id === m![1])!;
      Object.assign(r, b);
      return r as T;
    }
    m = /^\/content\/networks\/([^/]+)$/.exec(path);
    if (m) return { ...NETWORKS.find((x) => x.id === m![1]), ...b } as T;
    if (path === '/content/ideas/i-1') return { id: 'i-1', version: (b.version as number) + 1, topic: 'T', status: b.status ?? 'new', priority: 'medium', brand: { name: 'Solovei' } } as T;
    if (path === '/content/assets/as-1') return { id: 'as-1', title: b.title ?? 'Cover', version: (b.version as number) + 1, latest: null } as T;
    throw new Error(`unexpected PATCH ${path}`);
  };
  api.del = async <T>(path: string): Promise<T> => {
    calls.push({ method: 'DELETE', path });
    return { ok: true } as T;
  };
  return { api, calls, brands };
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
const call = async (client: Client, name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<any>;

function proposing() {
  const proposed: ProposedCall[] = [];
  return { proposed, confirm: { propose: async (c: ProposedCall) => { proposed.push(c); return { proposalId: 'p1', waitingOn: 'Roman' }; } } };
}

describe('create_brand', () => {
  it('creates the brand in a project named by key, with its card, accounts and rubrics, and answers as get_brand does', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res = await call(client, 'create_brand', {
      project: 'sol', name: 'Solovei', color: '#1f6feb', language: 'en', tone: 'Calm', bannedSymbols: ['—'],
      accounts: [{ network: 'x', handle: '@solovei', profileUrl: 'https://x.com/solovei' }, { network: 'LinkedIn', handle: 'Solovei', kind: 'page' }],
      rubrics: [{ name: 'Cases', targetShare: 60 }, { name: 'Analytics', targetShare: 40 }],
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    const out = body(res);
    expect(out).toMatchObject({ action: 'created', id: BRAND, url: `/content/brands/${BRAND}`, name: 'Solovei', project: { key: 'SOL' } });
    expect(out.accounts.map((a: Row) => [a.handle, a.network, a.profileUrl])).toEqual([['@solovei', 'X', 'https://x.com/solovei'], ['Solovei', 'LinkedIn', null]]);
    expect(out.rubrics.map((r: Row) => [r.name, r.targetShare])).toEqual([['Cases', 60], ['Analytics', 40]]);
    expect(out).not.toHaveProperty('warning');
    expect(calls.find((c) => c.method === 'POST' && c.path === '/content/brands')?.body).toEqual({
      projectId: PROJECT, name: 'Solovei', color: '#1f6feb', language: 'en', tone: 'Calm', bannedSymbols: ['—'],
      accounts: [
        { networkId: 'cnet_x', handle: '@solovei', url: 'https://x.com/solovei' },
        { networkId: 'cnet_linkedin', handle: 'Solovei', kind: 'page' },
      ],
      rubrics: [{ name: 'Cases', targetShare: 60 }, { name: 'Analytics', targetShare: 40 }],
    });
    // One write: the brand never stands without the accounts it was asked for with.
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('checks the project and every network before it creates anything', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const badProject = await call(client, 'create_brand', { project: 'NOPE', name: 'X' });
    expect(badProject.isError).toBe(true);
    expect(badProject.content[0].text).toMatch(/Project "NOPE" not found.*SOL \(Solovei\)/);
    const badNetwork = await call(client, 'create_brand', { project: 'SOL', name: 'X', accounts: [{ network: 'Mastodon', handle: '@x' }] });
    expect(badNetwork.isError).toBe(true);
    expect(badNetwork.content[0].text).toMatch(/No active network "Mastodon".*X \(x\), LinkedIn \(linkedin\).*create_network/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('creates nothing when an account is refused, and warns when the targets do not add up to 100', async () => {
    const { api, brands } = fake();
    const client = await connect(api);
    const refused = await call(client, 'create_brand', { project: 'Solovei', name: 'Solovei', accounts: [{ network: 'x', handle: '@broken' }] });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/The network is archived/);
    expect(brands).toEqual([]);
    const out = body(await call(client, 'create_brand', { project: 'Solovei', name: 'Solovei', rubrics: [{ name: 'Cases', targetShare: 70 }] }));
    expect(out.warning).toMatch(/add up to 70%/);
  });
});

describe('delete_brand', () => {
  it('deletes by the brand found, and under the confirm policy proposes by its id', async () => {
    const { api, calls, brands } = fake();
    brands.push({ id: BRAND, name: 'Solovei', version: 1, color: '#000000', card: {}, accounts: [], rubrics: [] });
    const direct = body(await call(await connect(api), 'delete_brand', { brand: 'solovei' }));
    expect(direct).toEqual({ action: 'deleted', id: BRAND, name: 'Solovei', project: 'SOL' });
    expect(calls.at(-1)).toEqual({ method: 'DELETE', path: `/content/brands/${BRAND}` });
    const { proposed, confirm } = proposing();
    const res = body(await call(await connect(api, { confirm }), 'delete_brand', { brand: 'Solovei' }));
    expect(res).toMatchObject({ proposed: true });
    expect(proposed).toEqual([{ tool: 'delete_brand', arguments: { brand: BRAND }, target: BRAND }]);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });
});

describe('networks', () => {
  it('lists the active networks with limits and presets, and their settings page', async () => {
    const { api } = fake();
    const out = body(await call(await connect(api), 'list_networks', {}));
    expect(out.url).toBe('/settings/content');
    expect(out.data.map((n: Row) => n.name)).toEqual(['X', 'LinkedIn']);
    expect(out.data[0]).toEqual({ id: 'cnet_x', kind: 'x', name: 'X', charLimit: 280, sizePresets: [{ label: 'Header', width: 1500, height: 500 }], archived: false });
  });

  it('creates one, and edits one by name, an archived one included', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    expect(body(await call(client, 'create_network', { kind: 'other', name: 'Bluesky', charLimit: 300 }))).toMatchObject({ action: 'created', name: 'Bluesky', url: '/settings/content' });
    await call(client, 'update_network', { network: 'mastodon', archived: false });
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/content/networks/cnet_old', body: { archived: false } });
  });
});

describe('accounts', () => {
  it('adds an account by network name, and archives or renames one by its handle', async () => {
    const { api, calls, brands } = fake();
    brands.push({ id: BRAND, name: 'Solovei', version: 1, color: '#000000', card: {}, accounts: [], rubrics: [] });
    const client = await connect(api);
    const added = body(await call(client, 'add_brand_account', { brand: 'Solovei', network: 'linkedin', handle: 'Solovei', kind: 'page' }));
    expect(added).toMatchObject({ action: 'added', brand: { url: `/content/brands/${BRAND}` }, account: { handle: 'Solovei', network: 'LinkedIn', kind: 'page' } });
    const archived = body(await call(client, 'update_brand_account', { account: 'solovei', archived: true }));
    expect(archived.account.archived).toBe(true);
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { archived: true } });
    // An archived account is still found, to bring it back.
    await call(client, 'update_brand_account', { account: 'Solovei', archived: false, profileUrl: null });
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { archived: false, url: null } });
  });

  it('asks for the brand when two brands share the handle, and refuses a call that changes nothing', async () => {
    const { api, brands } = fake();
    for (const id of [BRAND, '01JBRAND000000000000000002']) {
      brands.push({ id, name: id === BRAND ? 'Solovei' : 'Ordi', version: 1, card: {}, rubrics: [], accounts: [{ id: `a-${id}`, brandId: id, networkId: 'cnet_x', handle: '@team', archived: false }] });
    }
    const client = await connect(api);
    const twice = await call(client, 'update_brand_account', { account: '@team', handle: '@x' });
    expect(twice.content[0].text).toMatch(/More than one account is "@team".*Pass brand/);
    const nothing = await call(client, 'update_brand_account', { account: '@team', brand: 'Ordi' });
    expect(nothing.content[0].text).toMatch(/Nothing to change/);
  });
});

describe('the channel ordi publishes to', () => {
  it('connects and disconnects an account by its handle, and shows the channel without the token', async () => {
    const { api, brands } = fake();
    const account = { id: 'acc-tg', brandId: BRAND, network: { kind: 'telegram', name: 'Telegram', charLimit: 4096 }, handle: '@solovei_ua', kind: 'page', archived: false };
    brands.push({ id: BRAND, name: 'Solovei', version: 1, color: '#000000', card: {}, accounts: [account], rubrics: [] });
    const sent: unknown[] = [];
    api.put = (async (path: string, b: unknown) => { sent.push(['PUT', path, b]); return { ...account, channel: { kind: 'telegram', title: 'Solovei UA', username: 'solovei_ua', botUsername: 'solovei_bot' } }; }) as typeof api.put;
    api.del = (async (path: string) => { sent.push(['DELETE', path]); return { ...account, channel: null }; }) as typeof api.del;
    const client = await connect(api);
    const res = await call(client, 'connect_channel', { account: 'solovei_ua', channel: '@solovei_ua', botToken: '1:secret' });
    expect(body(res)).toMatchObject({ action: 'connected', account: { publishesTo: { channel: 'Solovei UA', bot: 'solovei_bot' } }, note: expect.stringMatching(/get_content says for each publication what happens to it/) });
    expect(res.content[0].text).not.toContain('secret');
    expect(body(await call(client, 'disconnect_channel', { account: '@solovei_ua' })).account).not.toHaveProperty('publishesTo');
    expect(sent).toEqual([['PUT', '/content/accounts/acc-tg/channel', { channel: '@solovei_ua', token: '1:secret' }], ['DELETE', '/content/accounts/acc-tg/channel']]);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'connect_channel')!;
    expect(tool.description).toMatch(/Only when a person asked for this and gave you the bot token.*never repeat it back/);
  });
});

describe('set_rubrics', () => {
  it('adds new rubrics, changes existing ones by name in any case, archives, and reports the target sum', async () => {
    const { api, calls, brands } = fake();
    brands.push({
      id: BRAND, name: 'Solovei', version: 1, color: '#000000', card: {}, accounts: [],
      rubrics: [{ id: 'r-1', brandId: BRAND, name: 'Cases', targetShare: 50, color: '#111111', archived: false }, { id: 'r-2', brandId: BRAND, name: 'Old', targetShare: 50, color: '#222222', archived: false }],
    });
    const out = body(await call(await connect(api), 'set_rubrics', {
      brand: 'Solovei',
      rubrics: [{ name: 'cases', targetShare: 60 }, { name: 'Old', archived: true }, { name: 'Analytics', targetShare: 40 }],
    }));
    expect(out.changes).toEqual(['changed Cases', 'changed Old', 'added Analytics']);
    expect(out.rubrics.filter((r: Row) => !r.archived).map((r: Row) => [r.name, r.targetShare])).toEqual([['Cases', 60], ['Analytics', 40]]);
    expect(out.rubricTargetSum).toBe(100);
    expect(out).not.toHaveProperty('warning');
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => [c.path, c.body])).toEqual([
      ['/content/rubrics/r-1', { targetShare: 60 }], ['/content/rubrics/r-2', { archived: true }],
    ]);
  });

  it('writes nothing when every rubric already is as given, and runs at once under the confirm policy', async () => {
    const { api, calls, brands } = fake();
    brands.push({ id: BRAND, name: 'Solovei', version: 1, card: {}, accounts: [], rubrics: [{ id: 'r-1', brandId: BRAND, name: 'Cases', targetShare: 100, color: '#111111', archived: false }] });
    const { proposed, confirm } = proposing();
    const out = body(await call(await connect(api, { confirm }), 'set_rubrics', { brand: BRAND, rubrics: [{ name: 'Cases', targetShare: 100 }] }));
    expect(out.changes).toEqual(['nothing: every rubric already was as given']);
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
    expect(proposed).toEqual([]);
  });
});

describe('publications: approve, return, pause, comment, delete', () => {
  it('approves the ids with the versions the person read, and lists what changed since', async () => {
    const { api, calls } = fake();
    const out = body(await call(await connect(api), 'approve_content', { items: [{ id: 'it-1', version: 3 }, { id: 'it-2', version: 5 }] }));
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/content/items/approve-bulk', body: { items: [{ id: 'it-1', version: 3 }, { id: 'it-2', version: 5 }] } });
    expect(out).toMatchObject({ approved: [{ id: 'it-1', url: '/content?item=it-1' }], changed: [{ id: 'it-2' }], refused: [] });
    expect(out.next).toMatch(/have the person look at it again/);
  });

  it('returns with the reason as the review comment, pauses and resumes, comments and deletes', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    expect(body(await call(client, 'return_content', { id: 'it-1', version: 3, reason: 'Shorter, please' }))).toMatchObject({ status: 'draft', returned: true, url: '/content?item=it-1' });
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/content/items/it-1/return', body: { version: 3, comment: 'Shorter, please' } });
    expect(body(await call(client, 'pause_content', { id: 'it-1', version: 4 }))).toMatchObject({ status: 'paused', pausedFrom: 'approved' });
    await call(client, 'pause_content', { id: 'it-1', version: 5, resume: true });
    expect(calls.at(-1)?.path).toBe('/content/items/it-1/resume');
    expect(body(await call(client, 'comment_on_content', { id: 'it-1', text: 'Looks good' }))).toEqual({ commentId: 'c-1', publication: 'it-1', url: '/content?item=it-1' });
    expect(body(await call(client, 'delete_content', { id: 'it-1', version: 6 }))).toEqual({ action: 'deleted', id: 'it-1' });
    expect(calls.at(-1)).toEqual({ method: 'DELETE', path: '/content/items/it-1?version=6' });
  });

  it('approves and returns at once under the confirm policy, and proposes a delete', async () => {
    const { api, calls } = fake();
    const { proposed, confirm } = proposing();
    // It reads the publication first: on a connected account the approval itself would publish it.
    const get = api.get.bind(api);
    api.get = (async (path: string) => (path === '/content/items/it-1' ? { id: 'it-1', delivery: null } : get(path))) as typeof api.get;
    const client = await connect(api, { confirm });
    expect(body(await call(client, 'approve_content', { items: [{ id: 'it-1', version: 3 }] })).approved).toHaveLength(1);
    expect(body(await call(client, 'delete_content', { id: 'it-1' }))).toMatchObject({ proposed: true });
    expect(proposed.map((p) => p.tool)).toEqual(['delete_content']);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });
});

describe('ideas and assets', () => {
  it('drops an idea and resolves a rubric by name against its brand', async () => {
    const { api, calls, brands } = fake();
    brands.push({ id: BRAND, name: 'Solovei', version: 1, card: {}, accounts: [], rubrics: [{ id: 'r-1', brandId: BRAND, name: 'Cases', archived: false }] });
    const client = await connect(api);
    const out = body(await call(client, 'update_idea', { id: 'i-1', version: 2, rubric: 'cases', status: 'dropped' }));
    expect(out).toMatchObject({ id: 'i-1', status: 'dropped', url: '/content/ideas?idea=i-1' });
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/content/ideas/i-1', body: { status: 'dropped', rubricId: 'r-1', version: 2 } });
    await call(client, 'delete_idea', { id: 'i-1', version: 3 });
    expect(calls.at(-1)).toEqual({ method: 'DELETE', path: '/content/ideas/i-1?version=3' });
  });

  it('edits an asset, rejects a version with its reason, and deletes an asset', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    expect(body(await call(client, 'update_asset', { id: 'as-1', version: 2, title: 'Cover v2', networks: ['x'] }))).toMatchObject({ action: 'updated', url: '/content/media/as-1' });
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/content/assets/as-1', body: { title: 'Cover v2', networks: ['cnet_x'], version: 2 } });
    await call(client, 'reject_asset_version', { assetVersionId: 'av-1', reason: 'Old logo' });
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/content/asset-versions/av-1/reject', body: { reason: 'Old logo' } });
    await call(client, 'delete_asset', { id: 'as-1' });
    expect(calls.at(-1)).toEqual({ method: 'DELETE', path: '/content/assets/as-1' });
  });
});
