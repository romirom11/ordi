/**
 * The publication tools (content plan 2026-11-30-001, U4, R26), against a
 * fake API: names in, ids out; the approved snapshot is what get_content
 * hands a publisher; mark_published's refusal says not to publish; every
 * status tool says an agent approves only on a person's word; and under the
 * confirm policy update_content and upsert_content
 * wait only when they would overwrite a person's work.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_SOMETIMES_APPROVAL_TOOLS, MCP_TOOLS, mcpCallNeedsApproval, mcpToolNeedsApproval } from '@ordi/shared';
import { buildServer, type BuildServerOptions, type ProposedCall } from './server';
import { OrdiApiError, OrdiClient } from './client';
import { APPROVAL_RULE, toInstant, updateNeedsApproval } from './content';

const BRAND = '01JBRAND000000000000000001';
const OTHER_BRAND = '01JBRAND000000000000000002';
const ITEM = '01JITEM0000000000000000001';
const HASH = 'a'.repeat(64);
const OTHER = '01K00000000000000000000L1N';
type Call = { method: string; path: string; body?: any };

const xNet = { id: 'cnet_x', kind: 'x', name: 'X', charLimit: 280 };
const liNet = { id: 'cnet_linkedin', kind: 'linkedin', name: 'LinkedIn', charLimit: 3000 };

const brands = [
  {
    id: BRAND, name: 'Ordi', color: '#000000', version: 1, project: { id: 'p-1', key: 'ORD', name: 'Ordi' },
    accounts: [
      { id: 'acc-x', handle: '@ordi_one', network: xNet, archived: false },
      { id: 'acc-li', handle: 'Ordi', network: liNet, archived: false },
    ],
    rubrics: [{ id: 'rub-1', name: 'Product', archived: false }, { id: 'rub-2', name: 'Old', archived: true }],
    card: { bannedSymbols: ['—'] },
  },
  {
    id: OTHER_BRAND, name: 'Solovei', color: '#111111', version: 1, project: { id: 'p-2', key: 'SOL', name: 'Solovei' },
    accounts: [{ id: 'acc-sol', handle: '@solovei', network: xNet, archived: false }],
    rubrics: [{ id: 'rub-9', name: 'Product', archived: false }],
    card: {},
  },
];

function item(overrides: Record<string, any> = {}) {
  return {
    id: ITEM, version: 3, status: 'draft', pausedFrom: null, returned: false,
    brand: { id: BRAND, name: 'Ordi', color: '#000000', projectId: 'p-1' },
    account: { id: 'acc-x', handle: '@ordi_one', archived: false, network: xNet },
    type: 'thread', publishAt: '2026-12-03T08:00:00.000Z', timezone: 'Europe/Kyiv', topic: 'Agents',
    rubric: { id: 'rub-1', name: 'Product' }, assignee: null, mediaNote: null, blocker: null, sources: [], targetUrl: null,
    publishedUrl: null, publishedAt: null, externalKey: null, siblingOf: null,
    parts: [{ body: '1/ Agents work' }, { body: '2/ They write — a lot' }],
    warnings: [{ kind: 'banned_symbol', part: 1, text: '—', message: 'Part 2 contains the banned symbol "—".' }],
    textBy: { id: 'u-agent', name: 'Writer', actorType: 'agent', you: true },
    snapshot: null, snapshotHash: null, approvedBy: null, approvedAt: null,
    access: { edit: true, review: false, delete: true, admin: false },
    ...overrides,
  };
}

/** A comment body as the API stores it: a rich-text document. */
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

type Handler = (call: Call) => unknown;

function fake(routes: Record<string, Handler> = {}, current: Record<string, any> = item()) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const calls: Call[] = [];
  const handle = (call: Call) => {
    calls.push(call);
    const key = `${call.method} ${call.path.split('?')[0]}`;
    if (routes[key]) return routes[key]!(call);
    if (key === 'GET /content/brands') return { data: brands };
    if (key === `GET /content/items/${ITEM}`) return current;
    if (key === `GET /content/items/${ITEM}/comments`) return { data: [] };
    if (key === 'GET /content/items') return { data: [current] };
    if (key === 'POST /content/items') return { ...current, ...call.body, parts: call.body.parts ?? current.parts };
    if (key === `PATCH /content/items/${ITEM}`) return { ...current, version: current.version + 1, parts: call.body.parts ?? current.parts };
    throw new Error(`unexpected ${key}`);
  };
  api.get = async <T>(path: string): Promise<T> => handle({ method: 'GET', path }) as T;
  api.post = async <T>(path: string, body?: unknown): Promise<T> => handle({ method: 'POST', path, body }) as T;
  api.patch = async <T>(path: string, body?: unknown): Promise<T> => handle({ method: 'PATCH', path, body }) as T;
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
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');

function confirming() {
  const proposed: ProposedCall[] = [];
  return { proposed, confirm: { propose: async (call: ProposedCall) => { proposed.push(call); return { proposalId: 'p1', waitingOn: 'Roman' }; } } };
}

describe('the catalog', () => {
  const NEW = ['list_content', 'get_content', 'create_content', 'update_content', 'upsert_content', 'submit_for_review', 'approve_content',
    'return_content', 'mark_published', 'duplicate_content', 'pause_content', 'comment_on_content', 'delete_content'];

  it('lists every publication tool with its title and kind', async () => {
    const client = await connect(fake().api);
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    for (const name of NEW) expect(names).toContain(name);
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('get_content')?.annotations).toMatchObject({ title: 'Get a publication', readOnlyHint: true });
    expect(byName.get('update_content')?.annotations).toMatchObject({ destructiveHint: true });
    expect(byName.get('upsert_content')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(byName.get('mark_published')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('approve_content')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('delete_content')?.annotations).toMatchObject({ destructiveHint: true });
  });

  it('says in every tool that touches status that an agent approves or returns only on a person\'s word', async () => {
    const client = await connect(fake().api);
    const desc = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? '']));
    for (const name of ['get_content', 'create_content', 'update_content', 'upsert_content', 'approve_content', 'return_content']) {
      expect(desc.get(name), name).toContain(APPROVAL_RULE);
    }
    expect(APPROVAL_RULE).toMatch(/only when a person who read it tells you to, never on your own judgement, your own drafts included/);
    expect(desc.get('submit_for_review')).toMatch(/A person then reviews it/);
    expect(desc.get('submit_for_review')).toMatch(/never that it is approved/);
  });

  it('tells a publisher to post exactly the snapshot, and what a stale refusal means', async () => {
    const client = await connect(fake().api);
    const desc = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? '']));
    expect(desc.get('get_content')).toMatch(/post exactly snapshot\.parts, in order, from snapshot\.account, with exactly the files of snapshot\.media attached, in that order \(download each from its fileUrl\), and nothing else/);
    expect(desc.get('get_content')).toMatch(/mark_published with the post's URL and snapshot\.hash/);
    expect(desc.get('mark_published')).toMatch(/changed after it was approved.*read it again with get_content and do not publish it/);
    expect(desc.get('create_content')).toMatch(/fix every warning with update_content before you submit_for_review/);
    expect(desc.get('update_content')).toMatch(/Read it with get_content first and send the version/);
    expect(desc.get('upsert_content')).toMatch(/updates the one publication instead of filing a second/);
  });

  it('decides in the handler whether update_content or upsert_content waits', () => {
    expect(MCP_SOMETIMES_APPROVAL_TOOLS).toEqual(expect.arrayContaining(['update_content', 'upsert_content']));
    expect(mcpToolNeedsApproval('update_content')).toBe(false);
    expect(mcpCallNeedsApproval('update_content', { id: ITEM, version: 1, parts: ['x'] })).toBe(false);
    expect(mcpCallNeedsApproval('upsert_content', { key: 'k', account: 'a', force: true })).toBe(false);
    for (const name of ['create_content', 'submit_for_review', 'mark_published', 'duplicate_content']) {
      expect(MCP_TOOLS[name as keyof typeof MCP_TOOLS].kind, name).toBe('write');
    }
  });
});

describe('list_content', () => {
  it('turns names and a local period into the API\'s filters, and keeps the text out of the rows', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'list_content', arguments: {
      from: '2026-12-01', to: '2026-12-07', timezone: 'Europe/Kyiv', brand: 'ordi', account: 'ordi_one', rubric: 'product', network: 'x', status: ['draft', 'in_review'],
    } }));
    const q = new URLSearchParams(calls.find((c) => c.path.startsWith('/content/items'))!.path.split('?')[1]);
    expect(Object.fromEntries(q)).toMatchObject({
      from: '2026-11-30T22:00:00.000Z', to: '2026-12-07T22:00:00.000Z', brandId: BRAND, accountId: 'acc-x', rubricId: 'rub-1', networkId: 'cnet_x', status: 'draft,in_review',
    });
    expect(res.data[0]).toMatchObject({ id: ITEM, version: 3, brand: 'Ordi', account: '@ordi_one', network: 'X', status: 'draft', rubric: 'Product', partCount: 2 });
    expect(res.data[0]).not.toHaveProperty('parts');
  });

  it('gives the text on request, and asks for the brand when a rubric name is on two', async () => {
    const { api } = fake();
    const client = await connect(api);
    const full = body(await client.callTool({ name: 'list_content', arguments: { withText: true } }));
    expect(full.data[0].parts).toEqual(['1/ Agents work', '2/ They write — a lot']);
    const twice: any = await client.callTool({ name: 'list_content', arguments: { rubric: 'Product' } });
    expect(twice.isError).toBe(true);
    expect(twice.content[0].text).toMatch(/More than one brand has a rubric "Product".*Pass brand/);
  });
});

describe('get_content', () => {
  it('hands an approved publication\'s snapshot, not its current parts, with the hash to mark it published', async () => {
    const approved = item({
      status: 'approved', snapshotHash: HASH, approvedBy: { id: 'u-roman', name: 'Roman' }, approvedAt: '2026-12-02T10:00:00.000Z',
      snapshot: { accountId: 'acc-x', accountHandle: '@ordi_one', networkId: 'cnet_x', type: 'thread', publishAt: '2026-12-03T08:00:00.000Z', targetUrl: null, parts: [{ body: '1/ Approved one' }, { body: '2/ Approved two' }], assets: [] },
    });
    const client = await connect(fake({}, approved).api);
    const card = body(await client.callTool({ name: 'get_content', arguments: { id: ITEM } }));
    expect(card.snapshot).toEqual({
      hash: HASH, account: '@ordi_one', type: 'thread', publishAt: '2026-12-03T08:00:00.000Z', targetUrl: null,
      parts: ['1/ Approved one', '2/ Approved two'], media: [], approvedBy: 'Roman', approvedAt: '2026-12-02T10:00:00.000Z',
    });
    expect(card.note).toMatch(/post exactly snapshot\.parts/);
    expect(card.version).toBe(3);
  });

  it('marks a draft not approved, counts each part against the limit, and carries the return reason', async () => {
    const { api } = fake({
      [`GET /content/items/${ITEM}/comments`]: () => ({ data: [
        { id: 'c-1', authorId: 'u-iryna', kind: 'comment', body: doc('nice'), createdAt: '2026-12-01T09:00:00Z' },
        { id: 'c-2', authorId: 'u-roman', kind: 'review', body: doc('Drop the dash in part 2'), createdAt: '2026-12-01T10:00:00Z' },
      ] }),
    }, item({ returned: true }));
    const client = await connect(api);
    const card = body(await client.callTool({ name: 'get_content', arguments: { id: ITEM } }));
    expect(card.snapshot).toBeNull();
    expect(card.note).toMatch(/Not approved: do not publish it/);
    expect(card.parts[1]).toEqual({ part: 2, text: '2/ They write — a lot', length: 21, limit: 280 });
    expect(card.warnings).toEqual(['Part 2 contains the banned symbol "—".']);
    expect(card.returned).toBe(true);
    expect(card.returnReason).toBe('Drop the dash in part 2');
  });

  // The fix: an agent read only the reasons a return left, never what people
  // wrote in the publication's comments.
  it('carries every comment on the publication, oldest first, each with its author', async () => {
    const { api } = fake({
      [`GET /content/items/${ITEM}/comments`]: () => ({ data: [
        { id: 'c-1', authorId: 'u-iryna', kind: 'comment', body: doc('Mention the 20% discount in part 1'), createdAt: '2026-12-01T09:00:00Z' },
        { id: 'c-2', authorId: 'u-roman', kind: 'review', body: doc('Drop the dash in part 2'), createdAt: '2026-12-01T10:00:00Z' },
        { id: 'c-3', authorId: 'u-agent', kind: 'comment', body: doc('Done, the dash is gone'), createdAt: '2026-12-01T11:00:00Z', editedAt: '2026-12-01T11:05:00Z' },
      ] }),
      'GET /users/lookup': () => ({ data: [{ id: 'u-iryna', name: 'Iryna' }, { id: 'u-roman', name: 'Roman' }, { id: 'u-agent', name: 'Writer' }] }),
    });
    const client = await connect(api);
    const card = body(await client.callTool({ name: 'get_content', arguments: { id: ITEM } }));
    expect(card.comments).toEqual([
      { id: 'c-1', author: 'Iryna', kind: 'comment', text: 'Mention the 20% discount in part 1', at: '2026-12-01T09:00:00Z' },
      { id: 'c-2', author: 'Roman', kind: 'review', text: 'Drop the dash in part 2', at: '2026-12-01T10:00:00Z' },
      { id: 'c-3', author: 'Writer', kind: 'comment', text: 'Done, the dash is gone', at: '2026-12-01T11:00:00Z', editedAt: '2026-12-01T11:05:00Z' },
    ]);
    expect(card.olderCommentsCursor).toBeNull();
    // Not returned: no reason to show, though a review comment is in the thread.
    expect(card.returnReason).toBeUndefined();
  });

  it('gives a long thread a page at a time, the newest first, and older pages by cursor', async () => {
    const thread = Array.from({ length: 45 }, (_, i) => ({
      id: `c-${i}`, authorId: 'u-iryna', kind: 'comment', body: doc(`Note ${i}`), createdAt: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`,
    }));
    const { api, calls } = fake({ [`GET /content/items/${ITEM}/comments`]: () => ({ data: thread }) });
    const client = await connect(api);
    const card = body(await client.callTool({ name: 'get_content', arguments: { id: ITEM } }));
    expect(card.comments.map((c: any) => c.text)).toEqual(thread.slice(25).map((_, i) => `Note ${i + 25}`));
    expect(card.olderCommentsCursor).toBe('c-25');

    const before = calls.length;
    const older = body(await client.callTool({ name: 'get_content', arguments: { id: ITEM, commentsCursor: card.olderCommentsCursor } }));
    // Only the comments: the card is not read again.
    expect(calls.slice(before).some((c) => c.path === `/content/items/${ITEM}`)).toBe(false);
    expect(older.parts).toBeUndefined();
    expect(older.comments.map((c: any) => c.text)).toEqual(thread.slice(5, 25).map((_, i) => `Note ${i + 5}`));
    expect(older.olderCommentsCursor).toBe('c-5');
    expect(older.next).toMatch(/commentsCursor/);

    const oldest = body(await client.callTool({ name: 'get_content', arguments: { id: ITEM, commentsCursor: older.olderCommentsCursor } }));
    expect(oldest.comments.map((c: any) => c.text)).toEqual(['Note 0', 'Note 1', 'Note 2', 'Note 3', 'Note 4']);
    expect(oldest.olderCommentsCursor).toBeNull();
    expect(oldest.next).toBeUndefined();

    const gone = await client.callTool({ name: 'get_content', arguments: { id: ITEM, commentsCursor: 'c-missing' } });
    expect(gone.isError).toBe(true);
  });
});

describe('the address of each record', () => {
  // The assistant links a record with the url a tool returned for it: a
  // publication opens at /content?item=<id>, and /content/<id> matches no route.
  const PAGE = `/content?item=${ITEM}`;

  it('gives every publication the tools return the path the app opens it at', async () => {
    const { api } = fake({ 'POST /content/items/upsert': () => ({ action: 'created', itemId: ITEM, changed: [], item: item() }) });
    const client = await connect(api);
    const call = async (name: string, args: Record<string, unknown>) => body(await client.callTool({ name, arguments: args }));
    expect((await call('list_content', {})).data[0].url).toBe(PAGE);
    expect((await call('get_content', { id: ITEM })).url).toBe(PAGE);
    expect((await call('create_content', { account: '@ordi_one', parts: ['x'] })).url).toBe(PAGE);
    expect((await call('update_content', { id: ITEM, version: 3, topic: 'x' })).url).toBe(PAGE);
    expect((await call('upsert_content', { brand: 'Ordi', key: 'k', account: '@ordi_one', parts: ['x'] })).url).toBe(PAGE);
  });

  it('gives a brand its page, from list_brands, get_brand and a publication\'s card', async () => {
    const client = await connect(fake().api);
    const call = async (name: string, args: Record<string, unknown>) => body(await client.callTool({ name, arguments: args }));
    expect((await call('list_brands', {})).data.map((b: any) => b.url)).toEqual([`/content/brands/${BRAND}`, `/content/brands/${OTHER_BRAND}`]);
    expect((await call('get_brand', { brand: 'Ordi' })).url).toBe(`/content/brands/${BRAND}`);
    expect((await call('get_content', { id: ITEM })).brand.url).toBe(`/content/brands/${BRAND}`);
  });
});

describe('create_content', () => {
  it('resolves the account and rubric by name, reads a local time in its zone, and returns the warnings to fix', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'create_content', arguments: {
      account: '@ORDI_ONE', type: 'thread', publishAt: '2026-12-03T10:00', timezone: 'Europe/Kyiv', rubric: 'product',
      parts: ['1/ Agents work', '2/ They write — a lot'],
    } }));
    expect(writes(calls)).toEqual([{ method: 'POST', path: '/content/items', body: {
      accountId: 'acc-x', type: 'thread', timezone: 'Europe/Kyiv', publishAt: '2026-12-03T08:00:00.000Z', rubricId: 'rub-1',
      parts: [{ body: '1/ Agents work' }, { body: '2/ They write — a lot' }],
    } }]);
    expect(res).toMatchObject({ id: ITEM, version: 3, status: 'draft', warnings: ['Part 2 contains the banned symbol "—".'] });
    expect(res.next).toMatch(/Fix every warning with update_content/);
  });

  it('writes a version for each account in also, and returns the warnings of every one', async () => {
    const other = item({ id: OTHER, siblingOf: ITEM, version: 1, account: { id: 'acc-li', handle: 'Ordi', network: { name: 'LinkedIn' } }, warnings: [] });
    const { api, calls } = fake({
      'POST /content/items': () => item({ siblings: [{ id: OTHER }] }),
      [`GET /content/items/${OTHER}`]: () => other,
    });
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'create_content', arguments: {
      account: '@ordi_one', type: 'thread', parts: ['One', 'Two'], also: [{ account: 'Ordi', type: 'post', parts: ['One and two'] }],
    } }));
    expect(writes(calls)).toEqual([{ method: 'POST', path: '/content/items', body: {
      accountId: 'acc-x', type: 'thread', parts: [{ body: 'One' }, { body: 'Two' }],
      also: [{ accountId: 'acc-li', type: 'post', parts: [{ body: 'One and two' }] }],
    } }]);
    expect(res.otherAccounts).toMatchObject([{ id: OTHER, version: 1, account: 'Ordi', warnings: [] }]);
    // Created, then one could not be read: still a success that names it, or a retry would file twins.
    const broken = await connect(fake({
      'POST /content/items': () => item({ siblings: [{ id: OTHER, version: 1, account: { handle: 'Ordi' } }] }),
      [`GET /content/items/${OTHER}`]: () => { throw new Error('timeout'); },
    }).api);
    const partial = body(await broken.callTool({ name: 'create_content', arguments: { account: '@ordi_one', parts: ['x'], also: [{ account: 'Ordi' }] } }));
    expect(partial.otherAccounts).toEqual([expect.objectContaining({ id: OTHER, account: 'Ordi', next: expect.stringMatching(/^Created, but/) })]);
    const gone: any = await client.callTool({ name: 'create_content', arguments: { account: '@ordi_one', parts: ['x'], also: [{ account: '@nobody' }] } });
    expect(gone.content[0].text).toMatch(/No active account "@nobody" on Ordi/);
  });

  it('refuses an archived rubric and a handle two brands share, naming what there is', async () => {
    const client = await connect(fake().api);
    const old: any = await client.callTool({ name: 'create_content', arguments: { account: '@ordi_one', rubric: 'Old', parts: ['x'] } });
    expect(old.isError).toBe(true);
    expect(old.content[0].text).toMatch(/Ordi has no active rubric "Old". Its rubrics: Product/);
    const noZone: any = await client.callTool({ name: 'create_content', arguments: { account: '@ordi_one', publishAt: '2026-12-03T10:00' } });
    expect(noZone.content[0].text).toMatch(/has no offset: pass timezone/);
    const missing: any = await client.callTool({ name: 'create_content', arguments: { account: '@nobody' } });
    expect(missing.content[0].text).toMatch(/No active account "@nobody".*@ordi_one \(X\) of Ordi/);
  });
});

describe('list_to_publish', () => {
  it('gives the queue as rows without text, for one brand when asked, and says how to publish one', async () => {
    const paths: string[] = [];
    const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
    api.get = async <T>(path: string) => {
      paths.push(path);
      if (path === '/content/brands') return { data: brands } as T;
      return { date: '2026-12-24', timeZone: 'Europe/Kyiv', due: [item({ status: 'approved', snapshot: { parts: [{ body: 'Approved text' }] }, snapshotHash: HASH })], moreDue: false, later: [] } as T;
    };
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildServer(api).connect(b);
    await client.connect(a);
    const res = await client.callTool({ name: 'list_to_publish', arguments: { brand: 'Ordi' } });
    expect(paths).toEqual(['/content/brands', `/content/publish-queue?brandId=${BRAND}`]);
    const text = (res.content as { text: string }[])[0]!.text;
    expect(JSON.parse(text)).toMatchObject({ today: '2026-12-24', due: [{ id: ITEM, version: 3, account: '@ordi_one' }], later: [] });
    // Neither text: the approved one is read, and posted, from get_content.
    expect(text).not.toMatch(/Approved text|Agents work/);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'list_to_publish')!;
    expect(tool.description).toMatch(/read it with get_content, post exactly its approved snapshot, then call mark_published/);
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
  });
});

describe('publishing ordi does itself', () => {
  const approvedWith = (delivery: Record<string, unknown> | null) => item({
    status: 'approved', snapshotHash: HASH, snapshot: { accountHandle: '@ordi_ua', type: 'post', publishAt: null, targetUrl: null, parts: [{ body: 'Approved text' }], assets: [] },
    delivery: delivery && { channel: { title: 'Ordi UA', username: 'ordi_ua' }, reason: null, problem: null, error: null, sent: 0, steps: 1, nextAttemptAt: null, links: [], canPublishNow: false, ...delivery },
  });
  const read = async (delivery: Record<string, unknown> | null) => body(await (await connect(fake({}, approvedWith(delivery)).api)).callTool({ name: 'get_content', arguments: { id: ITEM } }));

  it('tells an agent not to post what ordi sends, and leaves every other publication as it was', async () => {
    expect((await read(null)).note).toMatch(/To publish: post exactly snapshot\.parts.*then mark_published/);
    expect((await read({ state: 'manual', reason: 'type' })).note).toMatch(/To publish: post exactly snapshot\.parts/);
    for (const state of ['scheduled', 'sending', 'waiting', 'failed', 'unknown']) {
      const out = await read({ state, error: 'Telegram said no' });
      expect(out.note, state).toMatch(/do not post it/);
      expect(out.note, state).not.toMatch(/post exactly/);
      expect(out.delivery).toMatchObject({ state, channel: 'Ordi UA' });
    }
    // Published a moment after the card was read, or read by somebody who may not publish.
    expect((await read({ state: 'published' })).note).toMatch(/already published it to Ordi UA: do not post it/);
    const guest = item({ status: 'approved', snapshotHash: HASH, snapshot: { parts: [{ body: 'Approved text' }], assets: [] }, access: { edit: false } });
    expect(body(await (await connect(fake({}, guest).api)).callTool({ name: 'get_content', arguments: { id: ITEM } })).note).toMatch(/Publishing it is not yours/);
    expect((await read({ state: 'unknown' })).note).toMatch(/do not send it again\. Ask a person to look in the channel.*settle_content_delivery/);
    expect((await read({ state: 'manual', reason: 'late' })).note).toMatch(/waiting for a person's word.*When a person says it should go out, call publish_content_now/);
    expect((await read({ state: 'failed', sent: 1, steps: 3, links: ['https://t.me/ordi_ua/1'], error: 'No' }))).toMatchObject({ delivery: { sent: '1 of 3', links: ['https://t.me/ordi_ua/1'] }, note: expect.stringMatching(/goes on from what is already there/) });
    expect((await read({ state: 'scheduled', problem: { code: 'mixed_media', message: 'Mixed files' } })).note).toMatch(/cannot publish it to Ordi UA: Mixed files/);
  });

  it('publishes the hash it was given, waits for a person where a run asks first, and passes on what a person found', async () => {
    const done = approvedWith({ state: 'sending' });
    const { api, calls } = fake({ [`POST /content/items/${ITEM}/publish-now`]: () => done, [`POST /content/items/${ITEM}/delivery/settle`]: () => done }, done);
    const client = await connect(api);
    expect(body(await client.callTool({ name: 'publish_content_now', arguments: { id: ITEM, snapshotHash: ` ${HASH} ` } }))).toMatchObject({ delivery: { state: 'sending' } });
    expect(calls.at(-1)).toMatchObject({ body: { snapshotHash: HASH } });
    await client.callTool({ name: 'settle_content_delivery', arguments: { id: ITEM, outcome: 'posted', attempt: 'try-1', postUrl: 'https://t.me/ordi_ua/1' } });
    expect(calls.at(-1)).toMatchObject({ body: { outcome: 'posted', attempt: 'try-1', url: 'https://t.me/ordi_ua/1' } });

    const asked = confirming();
    const before = calls.length;
    await (await connect(api, { confirm: asked.confirm })).callTool({ name: 'publish_content_now', arguments: { id: ITEM, snapshotHash: HASH } });
    expect(asked.proposed).toMatchObject([{ tool: 'publish_content_now' }]);
    expect(writes(calls.slice(before))).toEqual([]);
    const desc = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? '']));
    expect(desc.get('publish_content_now')).toMatch(/cannot be called back: call it only when a person asks for this publication to go out now/);
    expect(desc.get('settle_content_delivery')).toMatch(/Only from what a person who looked says, never a guess/);
    expect(desc.get('get_content')).toMatch(/When it has a delivery, ordi publishes to that account by itself.*never post such a one yourself/);
  });
});

describe('approving where ordi then publishes by itself', () => {
  it('waits for a person when a run asks before irreversible actions, and only there', async () => {
    const connected = item({ status: 'in_review', delivery: { state: 'planned', channel: { title: 'Ordi UA', username: 'ordi_ua' } } });
    const routes = { 'POST /content/items/approve-bulk': () => ({ approved: [ITEM], changed: [], refused: [] }), [`POST /content/items/${ITEM}/resume`]: () => item({ status: 'approved' }), [`POST /content/items/${ITEM}/pause`]: () => item({ status: 'paused' }) };
    const approve = { name: 'approve_content', arguments: { items: [{ id: ITEM, version: 3 }] } };
    const resume = { name: 'pause_content', arguments: { id: ITEM, version: 3, resume: true } };

    const { api, calls } = fake(routes, connected);
    const asked = confirming();
    const client = await connect(api, { confirm: asked.confirm });
    await client.callTool(approve);
    await client.callTool(resume);
    expect(asked.proposed).toEqual([{ tool: 'approve_content', arguments: approve.arguments, target: ITEM }, { tool: 'pause_content', arguments: resume.arguments, target: ITEM }]);
    expect(writes(calls)).toEqual([]);
    // Pausing stops it going out, so it never waits.
    await client.callTool({ name: 'pause_content', arguments: { id: ITEM, version: 3 } });
    expect(writes(calls)).toHaveLength(1);

    // An account nobody connected: nothing goes out by itself. Nor does a run without the policy wait.
    const plain = fake(routes, item({ status: 'in_review', delivery: null }));
    await (await connect(plain.api, { confirm: asked.confirm })).callTool(approve);
    expect(writes(plain.calls)).toHaveLength(1);
    const free = fake(routes, connected);
    await (await connect(free.api)).callTool(approve);
    expect(free.calls).toHaveLength(1);
    expect(asked.proposed).toHaveLength(2);
    // A guest of the project approves as well, and is not told whether the account is connected: it waits.
    const hidden = item({ status: 'in_review' });
    delete (hidden as Record<string, unknown>).delivery;
    const guest = fake(routes, hidden);
    await (await connect(guest.api, { confirm: asked.confirm })).callTool(approve);
    expect(writes(guest.calls)).toEqual([]);
    expect(asked.proposed).toHaveLength(3);
  });
});

describe('get_writing_brief', () => {
  it('asks the API for the rules and the task, and says the agent writes and saves the text itself', async () => {
    const calls: Call[] = [];
    const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
    api.post = async <T>(path: string, body?: unknown) => {
      calls.push({ method: 'POST', path, body });
      return { brand: 'Ordi', network: { name: 'X', charLimit: 280 }, rules: 'Rules', task: 'Task' } as T;
    };
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildServer(api).connect(b);
    await client.connect(a);
    const res = await client.callTool({ name: 'get_writing_brief', arguments: { action: 'shorten', account_id: 'acc-x', text: ['One.', 'Two.'] } });
    expect(calls).toEqual([{ method: 'POST', path: '/content/writing-brief', body: { action: 'shorten', accountId: 'acc-x', parts: [{ body: 'One.' }, { body: 'Two.' }] } }]);
    expect(JSON.parse((res.content as { text: string }[])[0]!.text)).toMatchObject({ rules: 'Rules', task: 'Task' });
    const tool = (await client.listTools()).tools.find((t) => t.name === 'get_writing_brief')!;
    expect(tool.description).toMatch(/writes and saves nothing/);
    expect(tool.description).toMatch(/Asked for a suggestion or a version to look at, show it and change nothing/);
    expect(tool.description).toMatch(/save it with create_content or update_content only when the person asked/);
  });
});

describe('update_content', () => {
  it('reads first, sends the agent\'s version and only what it names', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, parts: ['1/ Agents work', '2/ They write, a lot'] } }));
    expect(calls[0]).toEqual({ method: 'GET', path: `/content/items/${ITEM}` });
    expect(writes(calls)).toEqual([{ method: 'PATCH', path: `/content/items/${ITEM}`, body: { parts: [{ body: '1/ Agents work' }, { body: '2/ They write, a lot' }], version: 3 } }]);
    expect(res).toMatchObject({ id: ITEM, version: 4 });
  });

  it('turns a version conflict into a re-read of the publication', async () => {
    const { api } = fake({
      [`PATCH /content/items/${ITEM}`]: () => { throw new OrdiApiError(409, 'version_conflict', 'The record was modified by someone else', { version: 5 }); },
    });
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, topic: 'x' } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/changed after you read it\. Its version is 5 now\. Read it again with get_content/);
    expect(res.content[0].text).not.toMatch(/get_task/);
  });

  it('says when an edit withdrew the approval', async () => {
    const { api } = fake({
      [`PATCH /content/items/${ITEM}`]: () => ({ ...item({ status: 'draft' }), version: 4 }),
    }, item({ status: 'approved' }));
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, publishAt: '2026-12-04T08:00:00Z' } }));
    expect(res.approval).toMatch(/withdrawn/);
  });

  describe('under the confirm policy', () => {
    it('runs the agent\'s fix of its own draft at once', async () => {
      const { api, calls } = fake();
      const { proposed, confirm } = confirming();
      const client = await connect(api, { confirm });
      const res = body(await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, parts: ['1/ a', '2/ b'], rubric: 'Product' } }));
      expect(proposed).toEqual([]);
      expect(res).toMatchObject({ id: ITEM, version: 4 });
      expect(writes(calls)).toHaveLength(1);
    });

    it('waits when it would rewrite text a person wrote, and writes nothing', async () => {
      const { api, calls } = fake({}, item({ textBy: { id: 'u-roman', name: 'Roman', actorType: 'user', you: false } }));
      const { proposed, confirm } = confirming();
      const client = await connect(api, { confirm });
      const res = body(await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, parts: ['rewritten'] } }));
      expect(res).toMatchObject({ proposed: true, proposalId: 'p1' });
      expect(proposed).toEqual([{ tool: 'update_content', arguments: { id: ITEM, version: 3, parts: ['rewritten'] }, target: ITEM }]);
      expect(writes(calls)).toEqual([]);
      // Anything but the text of that publication still runs.
      body(await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, mediaNote: 'A chart' } }));
      expect(writes(calls)).toHaveLength(1);
    });

    it('waits when it would take an approved publication back to draft', async () => {
      const { api, calls } = fake({}, item({ status: 'approved' }));
      const { proposed, confirm } = confirming();
      const client = await connect(api, { confirm });
      await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, publishAt: '2026-12-04T08:00:00Z' } });
      expect(proposed).toHaveLength(1);
      // The same time is no change: no approval is at stake.
      await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, publishAt: '2026-12-03T10:00+02:00', topic: 'Renamed' } });
      expect(proposed).toHaveLength(1);
      expect(writes(calls)).toHaveLength(1);
    });

    it('waits when it would only move an approved publication\'s status, which withdraws the approval', async () => {
      for (const current of [item({ status: 'approved' }), item({ status: 'paused', pausedFrom: 'approved' })]) {
        const { api, calls } = fake({}, current);
        const { proposed, confirm } = confirming();
        const client = await connect(api, { confirm });
        const res = body(await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 3, status: 'draft' } }));
        expect(res).toMatchObject({ proposed: true });
        expect(proposed).toEqual([{ tool: 'update_content', arguments: { id: ITEM, version: 3, status: 'draft' }, target: ITEM }]);
        expect(writes(calls)).toEqual([]);
      }
    });

    it('refuses a stale version instead of proposing a call that would fail', async () => {
      const { api } = fake({}, item({ textBy: { id: 'u-roman', name: 'Roman', actorType: 'user', you: false } }));
      const { proposed, confirm } = confirming();
      const client = await connect(api, { confirm });
      const res: any = await client.callTool({ name: 'update_content', arguments: { id: ITEM, version: 2, parts: ['x'] } });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/changed after you read it \(version 2; it is 3 now\)/);
      expect(proposed).toEqual([]);
    });
  });
});

describe('upsert_content', () => {
  const upserted = (action: string, extra: Record<string, unknown> = {}) => ({ action, itemId: ITEM, changed: ['parts'], item: item({ externalKey: 'k1' }), ...extra });

  it('sends the key, the account and the fields, with no dry run outside the confirm policy', async () => {
    const { api, calls } = fake({ 'POST /content/items/upsert': () => upserted('created') });
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'upsert_content', arguments: {
      brand: 'Ordi', key: '2026-12-03-x-agents', account: '@ordi_one', rubric: 'Product', publishAt: '2026-12-03T08:00:00Z', parts: ['one'],
    } }));
    expect(writes(calls)).toEqual([{ method: 'POST', path: '/content/items/upsert', body: {
      externalKey: '2026-12-03-x-agents', accountId: 'acc-x', rubricId: 'rub-1', publishAt: '2026-12-03T08:00:00.000Z', parts: [{ body: 'one' }],
    } }]);
    expect(res).toMatchObject({ action: 'created', id: ITEM, warnings: ['Part 2 contains the banned symbol "—".'] });
  });

  it('takes no blocker: a person sets that', async () => {
    const client = await connect(fake().api);
    const res: any = await client.callTool({ name: 'upsert_content', arguments: { key: 'k', account: '@ordi_one', blocker: 'x' } });
    expect(res.isError).toBe(true);
  });

  it('passes the API\'s refusal of a person\'s edit through, without a task hint', async () => {
    const { api } = fake({
      'POST /content/items/upsert': () => { throw new OrdiApiError(409, 'version_conflict', 'The publication with the key "k1" was changed in ordi since it was last written by upsert: … call again with force to replace it.', { itemId: ITEM, reason: 'edited' }); },
    });
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'] } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/changed in ordi since it was last written by upsert/);
    expect(res.content[0].text).not.toMatch(/get_task/);
  });

  describe('under the confirm policy', () => {
    function planned(dry: Record<string, unknown>) {
      if (dry.action === 'would_update' && dry.version === undefined) dry = { ...dry, version: 3 };
      return fake({ 'POST /content/items/upsert': (c) => (c.body.dryRun ? dry : upserted(dry.action === 'would_create' ? 'created' : 'updated')) });
    }

    it('creates and re-runs its own untouched content at once, pinned to what the dry run found', async () => {
      for (const [dry, expectItemId] of [[{ action: 'would_create', itemId: null, changed: ['parts'] }, null], [{ action: 'would_update', itemId: ITEM, changed: ['parts'] }, ITEM]] as const) {
        const { api, calls } = planned(dry);
        const { proposed, confirm } = confirming();
        const client = await connect(api, { confirm });
        await client.callTool({ name: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'] } });
        expect(proposed).toEqual([]);
        expect(writes(calls).map((c) => c.body)).toEqual([
          { externalKey: 'k1', accountId: 'acc-x', parts: [{ body: 'x' }], dryRun: true },
          { externalKey: 'k1', accountId: 'acc-x', parts: [{ body: 'x' }], expectItemId, ...(expectItemId ? { expectVersion: 3 } : {}) },
        ]);
      }
    });

    it('answers unchanged from the dry run and sends no second request, even with force', async () => {
      for (const force of [undefined, true]) {
        const { api, calls } = fake({ 'POST /content/items/upsert': () => ({ action: 'unchanged', itemId: ITEM, changed: [], version: 3, item: item({ externalKey: 'k1' }) }) });
        const { proposed, confirm } = confirming();
        const client = await connect(api, { confirm });
        const res = body(await client.callTool({ name: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'], ...(force ? { force } : {}) } }));
        expect(res).toMatchObject({ action: 'unchanged', id: ITEM, version: 3, status: 'draft', warnings: ['Part 2 contains the banned symbol "—".'] });
        expect(proposed).toEqual([]);
        expect(writes(calls).map((c) => c.body.dryRun)).toEqual([true]);
      }
    });

    it('turns a version that moved after the dry run into a re-read, not an overwrite', async () => {
      const { api } = fake({
        'POST /content/items/upsert': (c) => {
          if (c.body.dryRun) return { action: 'would_update', itemId: ITEM, changed: ['parts'], version: 3 };
          if (c.body.expectVersion === 3) throw new OrdiApiError(409, 'version_conflict', 'The record was modified by someone else', { itemId: ITEM, version: 4 });
          return upserted('updated');
        },
      });
      const { confirm } = confirming();
      const res: any = await (await connect(api, { confirm })).callTool({ name: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'] } });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/changed after you read it\. Its version is 4 now/);
    });

    it('waits when it would overwrite with force, naming the publication its key found', async () => {
      const { api, calls } = planned({ action: 'would_update', itemId: ITEM, changed: ['parts'], version: 3 });
      const { proposed, confirm } = confirming();
      const client = await connect(api, { confirm });
      const res = body(await client.callTool({ name: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'], force: true } }));
      expect(res).toMatchObject({ proposed: true });
      // Bound to the version the dry run read: approved later, it runs only on that one.
      expect(proposed).toEqual([{ tool: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'], force: true, version: 3 }, target: ITEM }]);
      // Only the dry run reached the API.
      expect(writes(calls).map((c) => c.body.dryRun)).toEqual([true]);
    });

    it('proposes nothing when the dry run refuses, and runs a forced create at once', async () => {
      const refused = fake({ 'POST /content/items/upsert': () => { throw new OrdiApiError(409, 'version_conflict', 'was changed in ordi since it was last written by upsert', {}); } });
      const a = confirming();
      const res: any = await (await connect(refused.api, { confirm: a.confirm })).callTool({ name: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'] } });
      expect(res.isError).toBe(true);
      expect(a.proposed).toEqual([]);

      const fresh = planned({ action: 'would_create', itemId: null, changed: ['parts'] });
      const b = confirming();
      await (await connect(fresh.api, { confirm: b.confirm })).callTool({ name: 'upsert_content', arguments: { key: 'k2', account: '@ordi_one', parts: ['x'], force: true } });
      expect(b.proposed).toEqual([]);
      expect(writes(fresh.calls)).toHaveLength(2);
    });

    it('an approved proposal runs pinned to its target and the version it was decided on, with no dry run of its own', async () => {
      const { api, calls } = fake({ 'POST /content/items/upsert': () => upserted('updated') });
      const client = await connect(api, { pinnedUpsertTarget: ITEM });
      await client.callTool({ name: 'upsert_content', arguments: { key: 'k1', account: '@ordi_one', parts: ['x'], force: true, version: 3 } });
      expect(writes(calls).map((c) => c.body)).toEqual([{ externalKey: 'k1', accountId: 'acc-x', parts: [{ body: 'x' }], force: true, expectVersion: 3, expectItemId: ITEM }]);
    });
  });
});

describe('submit_for_review, mark_published and duplicate_content', () => {
  it('submits with the version, and lists what is missing when it is not ready', async () => {
    const { api, calls } = fake({ [`POST /content/items/${ITEM}/submit`]: () => item({ status: 'in_review', version: 4 }) });
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'submit_for_review', arguments: { id: ITEM, version: 3 } }));
    expect(writes(calls)).toEqual([{ method: 'POST', path: `/content/items/${ITEM}/submit`, body: { version: 3 } }]);
    expect(res).toMatchObject({ status: 'in_review', version: 4, note: expect.stringMatching(/waits for a person/) });

    const notReady = fake({ [`POST /content/items/${ITEM}/submit`]: () => { throw new OrdiApiError(422, 'domain_rule', 'This publication is not ready for review: it has no rubric; it has no publish time.', { problems: ['it has no rubric', 'it has no publish time'] }); } });
    const refused: any = await (await connect(notReady.api)).callTool({ name: 'submit_for_review', arguments: { id: ITEM, version: 3 } });
    expect(refused.content[0].text).toBe('[not ready] This publication is not ready for review: it has no rubric; it has no publish time.');
  });

  it('marks published with the URL and the hash, and a stale refusal says not to publish', async () => {
    const ok = fake({ [`POST /content/items/${ITEM}/published`]: (c) => item({ status: 'published', publishedUrl: c.body.url, publishedAt: '2026-12-03T08:01:00Z' }) });
    const res = body(await (await connect(ok.api)).callTool({ name: 'mark_published', arguments: { id: ITEM, url: 'https://x.com/ordi_one/status/1', snapshotHash: ` ${HASH} ` } }));
    expect(writes(ok.calls)[0]!.body).toEqual({ url: 'https://x.com/ordi_one/status/1', snapshotHash: HASH });
    expect(res).toEqual({ id: ITEM, url: `/content?item=${ITEM}`, status: 'published', publishedUrl: 'https://x.com/ordi_one/status/1', publishedAt: '2026-12-03T08:01:00Z' });

    const stale = fake({ [`POST /content/items/${ITEM}/published`]: () => { throw new OrdiApiError(409, 'version_conflict', 'This publication changed since it was approved: the snapshot you published from is not the approved one.', { status: 'draft' }); } });
    const refused: any = await (await connect(stale.api)).callTool({ name: 'mark_published', arguments: { id: ITEM, url: 'https://x.com/ordi_one/status/1', snapshotHash: HASH } });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/^\[refused: changed since approval\]/);
    expect(refused.content[0].text).toMatch(/Do not publish it.*Read it again with get_content.*tell a person at once/);
    expect(refused.content[0].text).not.toMatch(/get_task/);
  });

  it('copies to another brand\'s account by handle', async () => {
    const { api, calls } = fake({ [`POST /content/items/${ITEM}/duplicate`]: () => item({ id: '01JITEM0000000000000000002', account: { id: 'acc-sol', handle: '@solovei', network: xNet } }) });
    const res = body(await (await connect(api)).callTool({ name: 'duplicate_content', arguments: { id: ITEM, account: 'solovei' } }));
    expect(writes(calls)).toEqual([{ method: 'POST', path: `/content/items/${ITEM}/duplicate`, body: { accountId: 'acc-sol' } }]);
    expect(res).toMatchObject({ id: '01JITEM0000000000000000002', copyOf: ITEM, account: '@solovei' });
  });
});

describe('toInstant', () => {
  it('reads a wall time in its zone on either side of a DST change, and keeps an offset as given', () => {
    expect(toInstant('2026-12-03T10:00', 'Europe/Kyiv', 'publishAt')).toBe('2026-12-03T08:00:00.000Z');
    expect(toInstant('2026-07-03T10:00', 'Europe/Kyiv', 'publishAt')).toBe('2026-07-03T07:00:00.000Z');
    expect(toInstant('2026-12-03', 'America/New_York', 'from')).toBe('2026-12-03T05:00:00.000Z');
    expect(toInstant('2026-12-03T10:00+02:00', undefined, 'publishAt')).toBe('2026-12-03T08:00:00.000Z');
    expect(() => toInstant('2026-12-03T10:00', 'Mars/Base', 'publishAt')).toThrow(/not a time zone/);
    expect(() => toInstant('next tuesday', 'Europe/Kyiv', 'publishAt')).toThrow(/not a date-time/);
  });
});

describe('updateNeedsApproval', () => {
  it('holds a rewrite of someone else\'s text and a change to an approved snapshot, nothing else', () => {
    const mine = item();
    const theirs = item({ textBy: { id: 'u', name: 'Roman', actorType: 'user', you: false } });
    expect(updateNeedsApproval(mine, { parts: [{ body: 'new' }] })).toBeNull();
    expect(updateNeedsApproval(theirs, { parts: [{ body: 'new' }] })).toMatch(/someone else wrote/);
    expect(updateNeedsApproval(theirs, { parts: mine.parts })).toBeNull();
    expect(updateNeedsApproval(item({ parts: [{ body: ' ' }], textBy: theirs.textBy }), { parts: [{ body: 'new' }] })).toBeNull();
    expect(updateNeedsApproval(theirs, { topic: 'x', rubricId: 'rub-1' })).toBeNull();
    const approved = item({ status: 'approved' });
    expect(updateNeedsApproval(approved, { targetUrl: 'https://x.com/a/status/1' })).toMatch(/approved/);
    expect(updateNeedsApproval(approved, { accountId: 'acc-x', type: 'thread' })).toBeNull();
    expect(updateNeedsApproval(item({ status: 'paused', pausedFrom: 'approved' }), { type: 'post' })).toMatch(/approved/);
    expect(updateNeedsApproval(approved, { blocker: 'wait' })).toBeNull();
    // A status move alone withdraws the approval too.
    expect(updateNeedsApproval(approved, { status: 'draft' })).toMatch(/out of approved/);
    expect(updateNeedsApproval(approved, { status: 'idea' })).toMatch(/out of approved/);
    expect(updateNeedsApproval(item({ status: 'paused', pausedFrom: 'approved' }), { status: 'draft' })).toMatch(/out of approved/);
    expect(updateNeedsApproval(mine, { status: 'idea' })).toBeNull();
  });
});

describe('client approval links', () => {
  const link = { id: 'l1', brand: { id: 'b1', name: 'ordi', color: '#000' }, label: 'Olha at Acme', url: 'https://ordi.test/r/secret-token', state: 'open', expiresAt: '2027-01-07T10:00:00.000Z', createdAt: '2026-12-24T10:00:00.000Z', createdBy: { id: 'u1', name: 'Roman' }, lastOpenedAt: null, items: [{ id: ITEM, title: 'Launch', status: 'in_review' }] };
  const routes = { 'POST /content/review-links': () => link, 'GET /content/review-links': () => ({ data: [link] }) };

  it('makes one for the person to pass on, and says the agent does not decide through it', async () => {
    const { api, calls } = fake(routes);
    const client = await connect(api);
    const out = body(await client.callTool({ name: 'create_review_link', arguments: { publications: [ITEM], label: 'Olha at Acme' } }));
    expect(writes(calls)).toMatchObject([{ path: '/content/review-links', body: { itemIds: [ITEM], label: 'Olha at Acme' } }]);
    expect(out).toMatchObject({ url: link.url, state: 'open', publications: [{ id: ITEM, status: 'in_review' }] });
    expect(out.next).toMatch(/give it to the person who asked.*Never open it or decide through it yourself/);
  });

  it('gives no address to a run that asks before irreversible actions: approving there waits for a person', async () => {
    const asked = confirming();
    const client = await connect(fake(routes).api, { confirm: asked.confirm });
    for (const [name, args] of [['create_review_link', { publications: [ITEM] }], ['list_review_links', {}]] as const) {
      const text = JSON.stringify(await client.callTool({ name, arguments: args }));
      expect(text).not.toContain('secret-token');
      expect(text).toContain('the person copies it in ordi');
    }
    expect(asked.proposed).toEqual([]);
  });

  it('names a client\'s approval and words as made through the link, never as a person of the workspace', async () => {
    const approved = item({ status: 'approved', snapshotHash: 'a'.repeat(64), snapshot: { accountHandle: '@ordi', type: 'post', publishAt: null, targetUrl: null, parts: [{ body: 'x' }], assets: [] }, approvedBy: { id: null, name: 'Olha', via: 'client_link' } });
    const { api } = fake({ [`GET /content/items/${ITEM}/comments`]: () => ({ data: [{ id: 'c1', authorId: null, clientName: null, kind: 'review', body: doc('Shorter, please'), createdAt: '2026-12-24T10:00:00.000Z' }] }) }, approved);
    const out = body(await (await connect(api)).callTool({ name: 'get_content', arguments: { id: ITEM } }));
    expect(out.snapshot.approvedBy).toBe('Olha (via client link)');
    expect(out.comments[0]).toMatchObject({ author: 'A client (via client link)', text: 'Shorter, please' });
  });
});
