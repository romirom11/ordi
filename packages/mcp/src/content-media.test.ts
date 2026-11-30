/**
 * The media library tools (content plan 2026-11-30-001, U6, R28), against a
 * fake API: upload_asset sends the file loose and then creates the asset or
 * a version that claims it; list_assets turns names into filters; attach and
 * detach send the publication's version, and under the confirm policy wait
 * for a person only when the publication is approved, since its media are
 * part of the approval. get_content hands the publisher the pinned media.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_SELF_PROPOSING_TOOLS, MCP_SOMETIMES_APPROVAL_TOOLS, MCP_TOOLS, mcpCallNeedsApproval, mcpToolNeedsApproval } from '@ordi/shared';
import { buildServer, type BuildServerOptions, type ProposedCall } from './server';
import { OrdiApiError, OrdiClient } from './client';

const BRAND = '01JBRAND000000000000000001';
const ITEM = '01JITEM0000000000000000001';
const ASSET = '01JASSET000000000000000001';
const V1 = '01JASSETV00000000000000001';
const V2 = '01JASSETV00000000000000002';
const HASH = 'b'.repeat(64);
const SRC1 = '/api/v1/files/att-1/1999999999.0123456789abcdef0123456789abcdef';
type Call = { method: string; path: string; body?: any };

const xNet = { id: 'cnet_x', kind: 'x', name: 'X', charLimit: 280, sizePresets: [{ label: 'Header', width: 1500, height: 500 }] };
const brands = [{ id: BRAND, name: 'Ordi', project: { key: 'ORD' }, accounts: [], rubrics: [], card: {} }];

const assetRow = (overrides: Record<string, any> = {}) => ({
  id: ASSET, version: 2, title: 'Launch cover', type: 'cover', status: 'approved', brand: { id: BRAND, name: 'Ordi' },
  networks: [xNet], sizePreset: 'Header', width: 1500, height: 500, tags: ['launch'], usedAt: 'X @ordi_one header', description: '',
  versionCount: 1, latest: { id: V1, versionNo: 1, comment: 'First cut', rejectedReason: null, file: { id: 'att-1', filename: 'cover.png', mime: 'image/png', size: 12, src: SRC1 } },
  ...overrides,
});

const pinned = (id = V1, versionNo = 1, extra: Record<string, any> = {}) => ({
  assetVersionId: id, position: 0, assetId: ASSET, title: 'Launch cover', type: 'cover', versionNo,
  file: { id: 'att-1', filename: 'cover.png', mime: 'image/png', size: 12, src: SRC1 }, assetStatus: 'approved', latestVersionNo: versionNo, rejectedReason: null, ...extra,
});

function item(overrides: Record<string, any> = {}) {
  return {
    id: ITEM, version: 4, status: 'draft', pausedFrom: null, returned: false,
    brand: { id: BRAND, name: 'Ordi' }, account: { id: 'acc-x', handle: '@ordi_one', network: xNet },
    type: 'post', publishAt: '2026-12-03T08:00:00.000Z', timezone: 'Europe/Kyiv', topic: 'Launch',
    parts: [{ body: 'We launch' }], warnings: [], assets: [], snapshot: null, snapshotHash: null, access: { edit: true },
    ...overrides,
  };
}

function fake(routes: Record<string, (call: Call) => unknown> = {}, current: Record<string, any> = item()) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const calls: Call[] = [];
  const handle = (call: Call) => {
    calls.push(call);
    const key = `${call.method} ${call.path.split('?')[0]}`;
    if (routes[key]) return routes[key]!(call);
    if (key === 'GET /content/brands') return { data: brands };
    if (key === 'GET /content/networks') return { data: [xNet, { id: 'cnet_linkedin', kind: 'linkedin', name: 'LinkedIn', sizePresets: [] }] };
    if (key === `GET /content/items/${ITEM}`) return current;
    if (key === `GET /content/items/${ITEM}/comments`) return { data: [] };
    if (key === 'POST /attachments') return { id: 'att-new', src: '/api/v1/files/att-new/1999999999.0123456789abcdef0123456789abcdef' };
    if (key === 'POST /content/assets') return assetRow({ title: call.body.title });
    if (key === `POST /content/assets/${ASSET}/versions`) return assetRow({ versionCount: 2, latest: { ...assetRow().latest, id: V2, versionNo: 2, comment: call.body.comment } });
    if (key === 'GET /content/assets') return { data: [assetRow()] };
    if (key === `GET /content/assets/${ASSET}`) return assetRow();
    if (key === `POST /content/items/${ITEM}/assets`) {
      return { ...current, version: current.version + 1, status: current.status === 'approved' ? 'draft' : current.status, assets: [pinned()], mediaWarnings: [], approvalWithdrawn: current.status === 'approved' };
    }
    if (key === `DELETE /content/items/${ITEM}/assets/${V1}`) return { ...current, version: current.version + 1, assets: [], mediaWarnings: [], approvalWithdrawn: false };
    throw new Error(`unexpected ${key}`);
  };
  api.get = async <T>(path: string): Promise<T> => handle({ method: 'GET', path }) as T;
  api.post = async <T>(path: string, body?: unknown): Promise<T> => handle({ method: 'POST', path, body }) as T;
  api.del = async <T>(path: string): Promise<T> => handle({ method: 'DELETE', path }) as T;
  api.postForm = async <T>(path: string, body: FormData): Promise<T> => handle({ method: 'POST', path, body }) as T;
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
const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');

function confirming() {
  const proposed: ProposedCall[] = [];
  return { proposed, confirm: { propose: async (call: ProposedCall) => { proposed.push(call); return { proposalId: 'p1', waitingOn: 'Roman' }; } } };
}

describe('the catalog', () => {
  it('lists the media tools with their titles and kinds', async () => {
    const client = await connect(fake().api);
    const byName = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    expect(byName.get('upload_asset')?.annotations).toMatchObject({ title: 'Upload a media asset', readOnlyHint: false, destructiveHint: false });
    expect(byName.get('list_assets')?.annotations).toMatchObject({ title: 'List media assets', readOnlyHint: true });
    expect(byName.get('attach_asset_to_content')?.annotations).toMatchObject({ title: 'Attach media to a publication', destructiveHint: true, idempotentHint: true });
    expect(byName.get('detach_asset_from_content')?.annotations).toMatchObject({ title: 'Detach media from a publication', destructiveHint: true, idempotentHint: true });
    expect(byName.get('attach_asset_to_content')?.description).toMatch(/approved publication takes it back to draft/);
  });

  it('decides in the handler whether a media change waits: only on an approved publication', () => {
    for (const name of ['attach_asset_to_content', 'detach_asset_from_content'] as const) {
      expect(MCP_SOMETIMES_APPROVAL_TOOLS).toContain(name);
      expect(MCP_SELF_PROPOSING_TOOLS).toContain(name);
      expect(mcpToolNeedsApproval(name)).toBe(false);
      expect(mcpCallNeedsApproval(name, { id: ITEM, version: 1 })).toBe(false);
      expect(MCP_TOOLS[name].kind).toBe('destructive');
    }
  });
});

describe('upload_asset', () => {
  it('uploads the file loose, then creates the asset claiming it, with names resolved', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'upload_asset', arguments: {
      filename: 'launch-cover.png', data: PNG_B64, brand: 'ordi', type: 'cover', networks: ['x'], sizePreset: 'Header', tags: ['launch'], comment: 'First cut',
    } }));
    const [upload, create] = writes(calls);
    expect(upload!.path).toBe('/attachments');
    expect((upload!.body as FormData).get('entityType')).toBeNull();
    expect(create).toMatchObject({ path: '/content/assets', body: {
      brandId: BRAND, title: 'launch-cover', type: 'cover', networks: ['cnet_x'], sizePreset: 'Header', tags: ['launch'], attachmentId: 'att-new', comment: 'First cut',
    } });
    expect(res).toMatchObject({ action: 'created', id: ASSET, size: '1500×500', latest: { assetVersionId: V1, versionNo: 1, filename: 'cover.png' } });
    // No signed link: one an agent holds can reach the run log through a later command.
    expect(JSON.stringify(res)).not.toContain('/api/v1/files/');
  });

  it('adds a version to an asset, and refuses new-asset fields with it', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'upload_asset', arguments: { filename: 'v2.png', data: PNG_B64, asset: ASSET, comment: 'Brighter' } }));
    expect(writes(calls)[1]).toMatchObject({ path: `/content/assets/${ASSET}/versions`, body: { attachmentId: 'att-new', comment: 'Brighter' } });
    expect(res).toMatchObject({ action: 'version_added', latest: { versionNo: 2, comment: 'Brighter' } });

    const mixed: any = await client.callTool({ name: 'upload_asset', arguments: { filename: 'v3.png', data: PNG_B64, asset: ASSET, title: 'New' } });
    expect(mixed.isError).toBe(true);
    expect(mixed.content[0].text).toMatch(/A new version takes only the file and a comment/);
  });

  it('uploads nothing when the brand or a network is wrong', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'upload_asset', arguments: { filename: 'c.png', data: PNG_B64, brand: 'Ordi', networks: ['myspace'] } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/No network "myspace"/);
    expect(writes(calls)).toEqual([]);
  });
});

describe('list_assets', () => {
  it('turns names into filters and gives each asset its newest file', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'list_assets', arguments: { brand: 'Ordi', network: 'x', type: ['cover'], status: ['approved'], tags: ['launch'], text: 'header' } }));
    const q = new URLSearchParams(calls.find((c) => c.path.startsWith('/content/assets'))!.path.split('?')[1]);
    expect(Object.fromEntries(q)).toMatchObject({ brandId: BRAND, networkId: 'cnet_x', type: 'cover', status: 'approved', tags: 'launch', q: 'header', limit: '51' });
    expect(res.data[0]).toMatchObject({ id: ASSET, title: 'Launch cover', networks: ['X'], usedAt: 'X @ordi_one header', latest: { assetVersionId: V1, filename: 'cover.png', mime: 'image/png' } });
  });

  it('returns ids and metadata, never a signed link to a file', async () => {
    const client = await connect(fake().api);
    const res = body(await client.callTool({ name: 'list_assets', arguments: {} }));
    expect(res.data[0].latest).not.toHaveProperty('url');
    // Its url is the asset's page in the library, not its file.
    expect(res.data[0].url).toBe(`/content/media/${ASSET}`);
    expect(JSON.stringify(res)).not.toContain('/api/v1/files/');
    const desc = (await client.listTools()).tools.find((t) => t.name === 'list_assets')!.description!;
    expect(desc).toMatch(/no link to a file/);
  });
});

describe('attach_asset_to_content and detach_asset_from_content', () => {
  it('attach sends the version and a 0-based position, and returns the media with their warnings', async () => {
    const { api, calls } = fake({
      [`POST /content/items/${ITEM}/assets`]: () => ({ ...item(), version: 5, assets: [pinned()], mediaWarnings: [{ code: 'asset_draft', message: '"Launch cover" is still a draft in the media library: make sure it is ready before this goes to review.' }], approvalWithdrawn: false }),
    });
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, asset: ASSET, position: 1 } }));
    // The asset is resolved to its newest version before the write, and the version is what is sent.
    expect(writes(calls)[0]).toMatchObject({ body: { version: 4, assetVersionId: V1, position: 0 } });
    expect(writes(calls)[0]!.body).not.toHaveProperty('assetId');
    expect(res).toMatchObject({ id: ITEM, version: 5, status: 'draft', media: [{ position: 1, assetVersionId: V1, filename: 'cover.png' }] });
    expect(JSON.stringify(res)).not.toContain('/api/v1/files/');
    expect(res.warnings).toEqual([expect.stringMatching(/still a draft/)]);
    expect(res).not.toHaveProperty('approval');
  });

  it('refuses a stale version before writing', async () => {
    const { api, calls } = fake();
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 3, asset: ASSET } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/\[conflict\].*it is 4 now/);
    expect(writes(calls)).toEqual([]);
  });

  it('says the approval went when it runs on an approved publication without the confirm policy', async () => {
    const { api } = fake({}, item({ status: 'approved' }));
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, asset: ASSET } }));
    expect(res).toMatchObject({ status: 'draft', approval: expect.stringMatching(/withdrawn/) });
  });

  it('detach sends the version in the query', async () => {
    const { api, calls } = fake({}, item({ assets: [pinned()] }));
    const client = await connect(api);
    const res = body(await client.callTool({ name: 'detach_asset_from_content', arguments: { id: ITEM, version: 4, assetVersionId: V1 } }));
    expect(writes(calls)[0]!.path).toBe(`/content/items/${ITEM}/assets/${V1}?version=4`);
    expect(res.media).toEqual([]);
  });

  it('turns an API conflict into a re-read instruction', async () => {
    const { api } = fake({ [`POST /content/items/${ITEM}/assets`]: () => { throw new OrdiApiError(409, 'version_conflict', 'The record was modified by someone else', { version: 6 }); } });
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, asset: ASSET } });
    expect(res.content[0].text).toMatch(/\[conflict\].*version is 6 now.*get_content/);
  });

  describe('under the confirm policy', () => {
    it('runs at once on a draft', async () => {
      const { proposed, confirm } = confirming();
      const { api, calls } = fake();
      const client = await connect(api, { confirm });
      await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, asset: ASSET } });
      await client.callTool({ name: 'detach_asset_from_content', arguments: { id: ITEM, version: 4, assetVersionId: V1 } });
      expect(proposed).toEqual([]);
      expect(writes(calls)).toHaveLength(2);
    });

    for (const current of [item({ status: 'approved' }), item({ status: 'paused', pausedFrom: 'approved' })]) {
      it(`waits for a person on a publication ${current.status === 'paused' ? 'paused from approved' : 'approved'}, by its id, and writes nothing`, async () => {
        const { proposed, confirm } = confirming();
        const { api, calls } = fake({}, current);
        const client = await connect(api, { confirm });
        const attached = body(await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, asset: ASSET } }));
        const detached = body(await client.callTool({ name: 'detach_asset_from_content', arguments: { id: ITEM, version: 4, assetVersionId: V1 } }));
        expect(attached).toMatchObject({ proposed: true, waitingOn: 'Roman' });
        expect(detached).toMatchObject({ proposed: true });
        // The asset's newest version as of the proposal: one uploaded while it waits is not the one attached.
        expect(proposed).toEqual([
          { tool: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, assetVersionId: V1 }, target: ITEM },
          { tool: 'detach_asset_from_content', arguments: { id: ITEM, version: 4, assetVersionId: V1 }, target: ITEM },
        ]);
        expect(writes(calls)).toEqual([]);
      });
    }
  });
});

describe('the version is resolved once', () => {
  it('pins the version the proposal saw, though a newer one is uploaded before a person approves it', async () => {
    const { proposed, confirm } = confirming();
    let latest = assetRow();
    const approved = item({ status: 'approved' });
    const { api } = fake({ [`GET /content/assets/${ASSET}`]: () => latest }, approved);
    const client = await connect(api, { confirm });
    await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, asset: ASSET } });
    expect(proposed[0]!.arguments).toEqual({ id: ITEM, version: 4, assetVersionId: V1 });
    // v2 lands while the proposal waits; then the person approves it and the stored call runs, as stored.
    latest = assetRow({ versionCount: 2, latest: { ...assetRow().latest, id: V2, versionNo: 2 } });
    const runner = fake({ [`GET /content/assets/${ASSET}`]: () => latest }, approved);
    await (await connect(runner.api)).callTool({ name: 'attach_asset_to_content', arguments: proposed[0]!.arguments });
    expect(writes(runner.calls)).toEqual([expect.objectContaining({ path: `/content/items/${ITEM}/assets`, body: expect.objectContaining({ assetVersionId: V1 }) })]);
    expect(runner.calls.some((c) => c.path.startsWith('/content/assets'))).toBe(false);
  });

  it('refuses an asset that has no file yet, writing nothing', async () => {
    const { api, calls } = fake({ [`GET /content/assets/${ASSET}`]: () => assetRow({ latest: null, versionCount: 0 }) });
    const client = await connect(api);
    const res: any = await client.callTool({ name: 'attach_asset_to_content', arguments: { id: ITEM, version: 4, asset: ASSET } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/has no file yet/);
    expect(writes(calls)).toEqual([]);
  });
});

describe('get_content', () => {
  it('lists the media in order, and the snapshot\'s pinned media with their files', async () => {
    const approved = item({
      status: 'approved', snapshotHash: HASH, approvedBy: { name: 'Roman' }, approvedAt: '2026-12-02T10:00:00.000Z',
      assets: [pinned(V1, 1, { latestVersionNo: 2 })],
      snapshot: { accountHandle: '@ordi_one', type: 'post', publishAt: '2026-12-03T08:00:00.000Z', targetUrl: null, parts: [{ body: 'We launch' }], assets: [V1] },
    });
    const client = await connect(fake({}, approved).api);
    const card = body(await client.callTool({ name: 'get_content', arguments: { id: ITEM } }));
    expect(card.media).toEqual([expect.objectContaining({ position: 1, assetVersionId: V1, versionNo: 1, newerVersion: 2, fileUrl: `http://test${SRC1}` })]);
    expect(card.snapshot.media).toEqual([expect.objectContaining({ assetVersionId: V1, filename: 'cover.png' })]);
    expect(card.note).toMatch(/with snapshot\.media attached in that order/);
  });

  it('tells the publisher, in get_content and mark_published, to post the snapshot\'s parts and media in order', async () => {
    const client = await connect(fake().api);
    const desc = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? '']));
    expect(desc.get('get_content')).toMatch(/post exactly snapshot\.parts, in order, from snapshot\.account, with exactly the files of snapshot\.media attached, in that order/);
    expect(desc.get('get_content')).toMatch(/not a newer version of a file or another file from the library/);
    expect(desc.get('get_content')).toMatch(/A snapshot with no media is posted as text alone/);
    expect(desc.get('mark_published')).toMatch(/only its snapshot\.parts and the files of its snapshot\.media, exactly and in order/);
  });

  it('leaves media out of the note when there are none', async () => {
    const approved = item({ status: 'approved', snapshotHash: HASH, snapshot: { parts: [{ body: 'We launch' }], assets: [] } });
    const card = body(await (await connect(fake({}, approved).api)).callTool({ name: 'get_content', arguments: { id: ITEM } }));
    expect(card.media).toEqual([]);
    expect(card.note).not.toMatch(/snapshot\.media/);
  });
});
