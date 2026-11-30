/**
 * Content planning, unit U6 (plan 2026-11-30-001): the media library.
 *
 * An asset answers to its brand's project; a guest of that project sees no
 * library, only the files a publication they can see carries (from review
 * on). A file is uploaded loose and claimed by a version, after which it
 * opens by the asset's rule. A publication pins asset versions in order,
 * and they are part of its approval: the snapshot and its hash cover them,
 * and any media change on an approved publication sends it back to draft.
 * A newer version of an asset changes no publication that pinned an older
 * one. Attaching a draft asset or a rejected version warns, and attaches.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { getDb, schema, eq, and } from '@ordi/db';
import { canonicalJson } from '@ordi/shared';
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { FILE_PATH_PATTERN, deadFileToken, verifyFileToken } from '../lib/file-tokens';
import { isPrivateTool, privateToolLine } from '../domains/agents/private-tools';

vi.mock('../lib/s3', () => import('./s3-mock'));

type Req = ReturnType<typeof reqAs>;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Req;
/** Admin of Acme, not on Beta (private). */
let member: Req;
/** A client: a guest of Acme only. */
let guest: Req;
/** An agent, a member of Acme. */
let agent: Req;
/** projects.read, on no project: a viewer of the workspace project Acme. */
let sales: Req;
let acme: string;
let beta: string;
let solovei: string;
let ordi: string;
let xAccount: string;
let rubric: string;

const PUBLISH_AT = '2026-12-01T09:00:00.000Z';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

async function upload(by: Req, name = 'cover.png'): Promise<string> {
  const fd = new FormData();
  fd.append('file', new File([PNG], name, { type: 'image/png' }), name);
  const res = await by.postForm('/attachments', fd);
  expect(res.status).toBe(201);
  return (await json(res)).id;
}

/** An asset of a brand with one uploaded version. */
async function asset(by: Req = owner, extra: Record<string, unknown> = {}) {
  const attachmentId = await upload(by);
  const res = await by.post('/content/assets', { brandId: solovei, title: 'Cover', type: 'cover', networks: ['cnet_x'], status: 'approved', attachmentId, comment: 'First cut', ...extra });
  expect(res.status).toBe(201);
  return json(res);
}

async function draft(by: Req = owner) {
  const res = await by.post('/content/items', { accountId: xAccount, rubricId: rubric, publishAt: PUBLISH_AT, topic: 'With media', parts: [{ body: 'Calls, analysed.' }] });
  expect(res.status).toBe(201);
  return json(res);
}

async function attach(by: Req, item: { id: string; version: number }, body: Record<string, unknown>) {
  return by.post(`/content/items/${item.id}/assets`, { version: item.version, ...body });
}

async function submit(item: { id: string; version: number }) {
  const res = await owner.post(`/content/items/${item.id}/submit`, { version: item.version });
  expect(res.status).toBe(200);
  return json(res);
}

async function approve(item: { id: string; version: number }) {
  const res = await owner.post(`/content/items/${item.id}/approve`, { version: item.version });
  expect(res.status).toBe(200);
  return json(res);
}

/** An approved publication carrying these assets' latest versions, in order. */
async function approvedWith(...assetIds: string[]) {
  let item = await draft();
  for (const assetId of assetIds) {
    const res = await attach(owner, item, { assetId });
    expect(res.status).toBe(200);
    item = await json(res);
  }
  return approve(await submit(item));
}

const hashOf = (snapshot: unknown) => createHash('sha256').update(canonicalJson(snapshot)).digest('hex');

/** Whether a signed path in a response opens its file (a live token), or went out dead. */
function linkOf(src: string): 'live' | 'dead' {
  const m = [...src.matchAll(FILE_PATH_PATTERN)][0]!;
  if (m[2] === deadFileToken(m[1]!)) return 'dead';
  return verifyFileToken(m[1]!, m[2]!) ? 'live' : 'dead';
}

async function urlStatus(by: Req, attachmentId: string): Promise<number> {
  return (await by.get(`/attachments/${attachmentId}/url`)).status;
}

async function activityActions(itemId: string): Promise<string[]> {
  return (await json(owner.get(`/content/items/${itemId}/activity`))).data.map((a: { action: string }) => a.action);
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  member = reqAs(users.member!.cookie);
  guest = reqAs(users.guest!.cookie);
  agent = reqAs(users.agent!.cookie);
  sales = reqAs(users.sales!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }));
  acme = (await json(owner.post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  beta = (await json(owner.post('/projects', { name: 'Beta', key: 'BET', projectTypeId: type.id, visibility: 'private' }))).id;
  for (const key of ['guest', 'agent'] as const) {
    await json(owner.post(`/projects/${acme}/members`, { userId: users[key]!.userId, role: 'member', canWriteTasks: true }));
  }
  await json(owner.post(`/projects/${acme}/members`, { userId: users.member!.userId, role: 'admin', canWriteTasks: true }));
  const { db } = getDb();
  await db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, users.agent!.userId));

  solovei = (await json(owner.post('/content/brands', { projectId: acme, name: 'Solovei' }))).id;
  ordi = (await json(owner.post('/content/brands', { projectId: beta, name: 'Ordi' }))).id;
  xAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@solovei' }))).id;
  rubric = (await json(owner.post(`/content/brands/${solovei}/rubrics`, { name: 'Analytics', targetShare: 40 }))).id;
});

describe('the library', () => {
  it('creates an asset with its first version, the preset size filled in, and claims the upload', async () => {
    const a = await asset(owner, { sizePreset: 'Header', tags: ['launch', 'q4'], usedAt: 'X @solovei header' });
    expect(a).toMatchObject({
      brand: { id: solovei }, title: 'Cover', type: 'cover', status: 'approved', sizePreset: 'Header', width: 1500, height: 500,
      tags: ['launch', 'q4'], usedAt: 'X @solovei header', versionCount: 1,
      networks: [{ id: 'cnet_x', kind: 'x' }],
      latest: { versionNo: 1, comment: 'First cut', rejectedReason: null, file: { filename: 'cover.png', mime: 'image/png' } },
      access: { edit: true, delete: true },
    });
    expect(a.versions).toHaveLength(1);
    const { db } = getDb();
    const [att] = await db.select().from(schema.attachments).where(eq(schema.attachments.id, a.latest.file.id));
    expect(att).toMatchObject({ entityType: 'content_asset_version', entityId: a.latest.id });
    expect(linkOf(a.latest.file.src)).toBe('live');
  });

  it('lists with filters: brand, type, network, status, tags and text', async () => {
    const banner = await asset(owner, { title: 'Launch banner', type: 'banner', networks: ['cnet_linkedin'], status: 'draft', tags: ['launch'], description: 'For the December launch' });
    const ids = async (q: string) => (await json(owner.get(`/content/assets?${q}`))).data.map((x: { id: string }) => x.id);
    expect(await ids(`brandId=${solovei}&type=banner`)).toEqual([banner.id]);
    expect(await ids('networkId=cnet_linkedin')).toEqual([banner.id]);
    expect(await ids('status=draft&tags=launch')).toEqual([banner.id]);
    expect(await ids('q=december')).toEqual([banner.id]);
    expect(await ids(`brandId=${ordi}`)).toEqual([]);
  });

  it('edits with optimistic locking: a stale version is a 409', async () => {
    const a = await asset();
    const ok = await owner.patch(`/content/assets/${a.id}`, { version: a.version, status: 'in_use', usedAt: 'X @solovei pinned post' });
    expect(ok.status).toBe(200);
    expect(await json(ok)).toMatchObject({ status: 'in_use', usedAt: 'X @solovei pinned post', version: a.version + 1 });
    const stale = await owner.patch(`/content/assets/${a.id}`, { version: a.version, title: 'Late' });
    expect(stale.status).toBe(409);
  });

  it('adds versions with a comment and rejects one with a reason', async () => {
    const a = await asset();
    const v2 = await owner.post(`/content/assets/${a.id}/versions`, { attachmentId: await upload(owner, 'cover-v2.png'), comment: 'Brighter' });
    expect(v2.status).toBe(201);
    const after = await json(v2);
    expect(after.latest).toMatchObject({ versionNo: 2, comment: 'Brighter', file: { filename: 'cover-v2.png' } });
    expect(after.versions.map((v: { versionNo: number }) => v.versionNo)).toEqual([2, 1]);
    const rejected = await json(owner.post(`/content/asset-versions/${after.latest.id}/reject`, { reason: 'Logo cut off' }));
    expect(rejected.latest).toMatchObject({ versionNo: 2, rejectedReason: 'Logo cut off', rejectedBy: { id: users.owner!.userId } });
  });

  it('claims only the caller\'s own loose upload', async () => {
    const theirs = await upload(member);
    const res = await owner.post('/content/assets', { brandId: solovei, title: 'Not mine', attachmentId: theirs });
    expect(res.status).toBe(400);
    const a = await asset();
    // Already claimed by a version: not claimable again.
    const again = await owner.post(`/content/assets/${a.id}/versions`, { attachmentId: a.latest.file.id });
    expect(again.status).toBe(400);
  });

  it('claims no loose upload that a record names, even the caller\'s own: a PDF page\'s file stays the page\'s', async () => {
    const spaceId = (await json(owner.post('/spaces', { name: 'Brand book', visibility: 'workspace' }))).id;
    const fd = new FormData();
    fd.append('file', new File([new TextEncoder().encode('%PDF-1.4\n%%EOF')], 'brand-book.pdf', { type: 'application/pdf' }), 'brand-book.pdf');
    const pdf = (await json(owner.postForm('/attachments', fd))).id as string;
    expect((await owner.post('/pages', { spaceId, title: 'Brand book', type: 'pdf', fileId: pdf })).status).toBe(201);
    const [before] = await getDb().db.select().from(schema.attachments).where(eq(schema.attachments.id, pdf));
    expect(before).toMatchObject({ entityType: null, entityId: null });

    const created = await owner.post('/content/assets', { brandId: solovei, title: 'Brand book', attachmentId: pdf });
    expect(created.status).toBe(400);
    const a = await asset();
    const version = await owner.post(`/content/assets/${a.id}/versions`, { attachmentId: pdf });
    expect(version.status).toBe(400);
    // Both refusals read as an unknown file, and the file is the page's as it was.
    expect((await json(version)).error.message).toBe((await json(created)).error.message);
    const [after] = await getDb().db.select().from(schema.attachments).where(eq(schema.attachments.id, pdf));
    expect(after).toMatchObject({ entityType: null, entityId: null });
    expect((await json(owner.get(`/content/assets/${a.id}`))).versionCount).toBe(1);
  });

  it('rejects a version once: a second rejection, or two at the same moment, is a 409 and the first reason stands', async () => {
    const a = await asset();
    const v1 = a.latest.id;
    const [first, second] = await Promise.all([
      owner.post(`/content/asset-versions/${v1}/reject`, { reason: 'Logo cut off' }),
      member.post(`/content/asset-versions/${v1}/reject`, { reason: 'Wrong colours' }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const won = first.status === 200 ? 'Logo cut off' : 'Wrong colours';
    const conflict = await json(first.status === 409 ? first : second);
    expect(conflict.error.code).toBe('version_conflict');
    const now = await json(owner.get(`/content/assets/${a.id}`));
    expect(now.latest.rejectedReason).toBe(won);
    const again = await owner.post(`/content/asset-versions/${v1}/reject`, { reason: 'Changed my mind' });
    expect(again.status).toBe(409);
    expect((await json(owner.get(`/content/assets/${a.id}`))).latest.rejectedReason).toBe(won);
    const trail = (await json(owner.get(`/content/assets/${a.id}/activity`))).data.filter((x: { action: string }) => x.action === 'version_rejected');
    expect(trail).toHaveLength(1);
  });

  it('keeps an asset file out of the generic attachment routes', async () => {
    const a = await asset();
    expect((await owner.get(`/attachments?entityType=content_asset_version&entityId=${a.latest.id}`)).status).toBe(400);
    expect((await owner.patch(`/attachments/${a.latest.file.id}`, { filename: 'renamed.png' })).status).toBe(400);
    expect((await owner.del(`/attachments/${a.latest.file.id}`)).status).toBe(400);
  });
});

describe('access', () => {
  it('follows the brand\'s project: a private project\'s library is invisible to non-members', async () => {
    const attachmentId = await upload(owner);
    const ordiAsset = await json(owner.post('/content/assets', { brandId: ordi, title: 'Ordi cover', attachmentId }));
    expect((await member.get(`/content/assets/${ordiAsset.id}`)).status).toBe(404);
    expect((await json(member.get('/content/assets'))).data.map((x: { id: string }) => x.id)).not.toContain(ordiAsset.id);
    expect((await member.post('/content/assets', { brandId: ordi, title: 'Sneaky' })).status).toBe(404);
    expect(await urlStatus(member, ordiAsset.latest.file.id)).toBe(404);
  });

  it('shows a guest no library, and lets no guest write one', async () => {
    const a = await asset();
    expect((await guest.get('/content/assets')).status).toBe(403);
    expect((await guest.get(`/content/assets/${a.id}`)).status).toBe(404);
    expect((await guest.post('/content/assets', { brandId: solovei, title: 'Client logo' })).status).toBe(403);
    expect((await guest.patch(`/content/assets/${a.id}`, { version: a.version, title: 'x' })).status).toBe(404);
  });

  it('lets a viewer read but not write, and an agent member upload and attach', async () => {
    const a = await asset();
    expect((await sales.get(`/content/assets/${a.id}`)).status).toBe(200);
    expect((await json(sales.get(`/content/assets/${a.id}`))).access).toEqual({ edit: false, delete: false });
    expect((await sales.post('/content/assets', { brandId: solovei, title: 'Viewer' })).status).toBe(403);
    expect((await sales.patch(`/content/assets/${a.id}`, { version: a.version, title: 'x' })).status).toBe(403);

    const mine = await asset(agent, { title: 'Agent card', type: 'card' });
    expect(mine.createdBy).toBe(users.agent!.userId);
    const item = await draft(agent);
    const res = await attach(agent, item, { assetId: mine.id });
    expect(res.status).toBe(200);
    expect((await json(res)).assets).toHaveLength(1);
  });

  it('opens a version\'s file for each role by the asset\'s rule, and for a guest only through a publication from review on', async () => {
    const a = await asset();
    const fileId = a.latest.file.id;
    expect(await urlStatus(owner, fileId)).toBe(200);
    expect(await urlStatus(member, fileId)).toBe(200);
    expect(await urlStatus(sales, fileId)).toBe(200);
    expect(await urlStatus(agent, fileId)).toBe(200);
    expect(await urlStatus(guest, fileId)).toBe(404);

    // Pinned on a draft: still closed to the guest, who cannot see the draft.
    let item = await json(attach(owner, await draft(), { assetId: a.id }));
    expect(await urlStatus(guest, fileId)).toBe(404);
    // In review: the guest sees the publication, and its media.
    item = await submit(item);
    expect(await urlStatus(guest, fileId)).toBe(200);
    const card = await json(guest.get(`/content/items/${item.id}`));
    expect(card.assets).toHaveLength(1);
    expect(card.assets[0]).toMatchObject({ assetId: a.id, title: 'Cover', versionNo: 1, file: { id: fileId } });
    // The library's working state is not the guest's.
    expect(card.assets[0].assetStatus).toBeUndefined();
    expect(card.assets[0].rejectedReason).toBeUndefined();
    expect(linkOf(card.assets[0].file.src)).toBe('live');
    // A newer version nobody pinned stays closed to the guest.
    const v2 = await json(owner.post(`/content/assets/${a.id}/versions`, { attachmentId: await upload(owner) }));
    expect(await urlStatus(guest, v2.latest.file.id)).toBe(404);
    // Back to draft: closed again.
    const back = await owner.patch(`/content/items/${item.id}`, { version: item.version, status: 'draft' });
    expect(back.status).toBe(200);
    expect(await urlStatus(guest, fileId)).toBe(404);
  });

  it('refuses another brand\'s asset, and a guest\'s media change', async () => {
    const attachmentId = await upload(owner);
    const ordiAsset = await json(owner.post('/content/assets', { brandId: ordi, title: 'Ordi cover', attachmentId }));
    const item = await draft();
    expect((await attach(owner, item, { assetId: ordiAsset.id })).status).toBe(404);
    const a = await asset();
    const inReview = await submit(await json(attach(owner, item, { assetId: a.id })));
    expect((await guest.del(`/content/items/${inReview.id}/assets/${a.latest.id}?version=${inReview.version}`)).status).toBe(403);
  });
});

describe('the content module switch', () => {
  it('refuses media files to everyone while Content is off, and opens them again when it is back on', async () => {
    const a = await asset();
    const fileId = a.latest.file.id;
    expect(await urlStatus(owner, fileId)).toBe(200);
    expect((await owner.patch('/settings/workspace', { modules: { content: false } })).status).toBe(200);
    try {
      expect(await urlStatus(owner, fileId)).toBe(404);
      expect(await urlStatus(member, fileId)).toBe(404);
    } finally {
      await owner.patch('/settings/workspace', { modules: { content: true } });
    }
    expect(await urlStatus(owner, fileId)).toBe(200);
  });
});

describe('approval integrity', () => {
  it('pins the media, in order, into the snapshot and its hash', async () => {
    const one = await asset();
    const two = await asset(owner, { title: 'Second' });
    const item = await approvedWith(one.id, two.id);
    expect(item.status).toBe('approved');
    expect(item.snapshot.assets).toEqual([one.latest.id, two.latest.id]);
    expect(item.snapshotHash).toBe(hashOf(item.snapshot));
    // The hash covers the media: the same snapshot without them hashes otherwise.
    expect(hashOf({ ...item.snapshot, assets: [] })).not.toBe(item.snapshotHash);
    expect(hashOf({ ...item.snapshot, assets: [two.latest.id, one.latest.id] })).not.toBe(item.snapshotHash);
    const { db } = getDb();
    const [stored] = await db.select().from(schema.contentItemApprovals).where(eq(schema.contentItemApprovals.itemId, item.id));
    expect((stored!.snapshot as { assets: string[] }).assets).toEqual([one.latest.id, two.latest.id]);
  });

  it('keeps the hash of a publication with no media as it was before media existed', async () => {
    const item = await approve(await submit(await draft()));
    expect(item.snapshot.assets).toEqual([]);
    expect(item.snapshotHash).toBe(hashOf(item.snapshot));
  });

  const changes: Array<[string, (item: { id: string; version: number; assets: Array<{ assetVersionId: string }> }, spare: { id: string; latest: { id: string } }) => Response | Promise<Response>]> = [
    ['attaching', (item, spare) => attach(owner, item, { assetId: spare.id })],
    ['detaching', (item) => owner.del(`/content/items/${item.id}/assets/${item.assets[0]!.assetVersionId}?version=${item.version}`)],
    ['reordering', (item) => owner.put(`/content/items/${item.id}/assets`, { version: item.version, assetVersionIds: item.assets.map((a) => a.assetVersionId).reverse() })],
    ['swapping', (item, spare) => attach(owner, item, { assetVersionId: spare.latest.id, replaces: item.assets[0]!.assetVersionId })],
  ];
  for (const [what, change] of changes) {
    it(`sends an approved publication back to draft when ${what} media, with an activity line, and refuses the old hash`, async () => {
      const one = await asset();
      const two = await asset(owner, { title: 'Second' });
      const spare = await asset(owner, { title: 'Spare' });
      const item = await approvedWith(one.id, two.id);
      const res = await change(item, spare);
      expect(res.status).toBe(200);
      const after = await json(res);
      expect(after).toMatchObject({ status: 'draft', approvalWithdrawn: true, version: item.version + 1, snapshot: null });
      expect(await activityActions(item.id)).toContain('approval_withdrawn');
      const published = await owner.post(`/content/items/${item.id}/published`, { url: 'https://x.com/solovei/status/1', snapshotHash: item.snapshotHash });
      expect(published.status).toBe(409);
    });
  }

  it('withdraws the approval of a publication paused from approved, which then resumes to draft', async () => {
    const one = await asset();
    const two = await asset(owner, { title: 'Second' });
    const item = await approvedWith(one.id, two.id);
    const paused = await json(owner.post(`/content/items/${item.id}/pause`, { version: item.version }));
    const res = await owner.del(`/content/items/${item.id}/assets/${one.latest.id}?version=${paused.version}`);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ status: 'paused', pausedFrom: 'draft', approvalWithdrawn: true });
  });

  it('refuses a media change on a published publication', async () => {
    const one = await asset();
    const item = await approvedWith(one.id);
    const published = await json(owner.post(`/content/items/${item.id}/published`, { url: 'https://x.com/solovei/status/2', snapshotHash: item.snapshotHash }));
    expect(published.status).toBe('published');
    expect((await owner.del(`/content/items/${item.id}/assets/${one.latest.id}?version=${published.version}`)).status).toBe(422);
  });

  it('keeps pinned versions when the asset gets a newer one, and publishes against the same hash', async () => {
    const one = await asset();
    const item = await approvedWith(one.id);
    const updated = await json(owner.post(`/content/assets/${one.id}/versions`, { attachmentId: await upload(owner, 'v2.png'), comment: 'v2' }));
    expect(updated.latest.versionNo).toBe(2);
    const card = await json(owner.get(`/content/items/${item.id}`));
    expect(card).toMatchObject({ status: 'approved', version: item.version, snapshotHash: item.snapshotHash });
    expect(card.assets[0]).toMatchObject({ assetVersionId: one.latest.id, versionNo: 1, latestVersionNo: 2, latestVersionId: updated.latest.id });
    const published = await owner.post(`/content/items/${item.id}/published`, { url: 'https://x.com/solovei/status/3', snapshotHash: item.snapshotHash });
    expect(published.status).toBe(200);
    // The asset's own read lists where it is pinned, by version.
    const read = await json(owner.get(`/content/assets/${one.id}`));
    expect(read.usedIn).toEqual([expect.objectContaining({ itemId: item.id, versionNo: 1, status: 'published' })]);
  });

  it('swaps in the version the card named, though a newer one was uploaded after it was read ("Use vN")', async () => {
    const one = await asset();
    let item = await json(attach(owner, await draft(), { assetId: one.id }));
    const v2 = await json(owner.post(`/content/assets/${one.id}/versions`, { attachmentId: await upload(owner, 'v2.png') }));
    const seen = (await json(owner.get(`/content/items/${item.id}`))) as { id: string; version: number; assets: Array<{ latestVersionId: string }> };
    expect(seen.assets[0]!.latestVersionId).toBe(v2.latest.id);
    // v3 lands between reading the card and clicking "Use v2".
    await owner.post(`/content/assets/${one.id}/versions`, { attachmentId: await upload(owner, 'v3.png') });
    item = await json(attach(owner, seen, { assetVersionId: seen.assets[0]!.latestVersionId, replaces: one.latest.id }));
    expect(item.assets.map((m: { assetVersionId: string; versionNo: number }) => [m.assetVersionId, m.versionNo])).toEqual([[v2.latest.id, 2]]);
  });

  it('keeps a draft a draft and leaves its approval history alone', async () => {
    const one = await asset();
    const item = await draft();
    const res = await json(attach(owner, item, { assetId: one.id }));
    expect(res).toMatchObject({ status: 'draft', approvalWithdrawn: false, version: item.version + 1 });
    expect(await activityActions(item.id)).toContain('media_attached');
  });
});

describe('attach warnings', () => {
  it('warns on a draft asset and attaches anyway', async () => {
    const a = await asset(owner, { status: 'draft' });
    const res = await json(attach(owner, await draft(), { assetId: a.id }));
    expect(res.assets).toHaveLength(1);
    expect(res.mediaWarnings).toEqual([expect.objectContaining({ code: 'asset_draft', assetId: a.id })]);
  });

  it('warns on a rejected latest version and attaches anyway', async () => {
    const a = await asset();
    await owner.post(`/content/asset-versions/${a.latest.id}/reject`, { reason: 'Wrong colours' });
    const res = await json(attach(owner, await draft(), { assetId: a.id }));
    expect(res.assets[0]).toMatchObject({ assetVersionId: a.latest.id, rejectedReason: 'Wrong colours' });
    expect(res.mediaWarnings).toEqual([expect.objectContaining({ code: 'version_rejected', message: expect.stringContaining('Wrong colours') })]);
  });

  it('gives no warning for an approved asset', async () => {
    const a = await asset();
    expect((await json(attach(owner, await draft(), { assetId: a.id }))).mediaWarnings).toEqual([]);
  });
});

describe('a stale version', () => {
  it('is a 409 for attach, detach and reorder, with nothing changed', async () => {
    const a = await asset();
    const b = await asset(owner, { title: 'Second' });
    const item = await draft();
    const one = await json(attach(owner, item, { assetId: a.id }));
    expect((await attach(owner, item, { assetId: b.id })).status).toBe(409);
    expect((await owner.del(`/content/items/${item.id}/assets/${a.latest.id}?version=${item.version}`)).status).toBe(409);
    expect((await owner.put(`/content/items/${item.id}/assets`, { version: item.version, assetVersionIds: [a.latest.id] })).status).toBe(409);
    const { db } = getDb();
    const rows = await db.select().from(schema.contentItemAssets).where(and(eq(schema.contentItemAssets.itemId, item.id)));
    expect(rows.map((r) => r.assetVersionId)).toEqual([a.latest.id]);
    expect(one.version).toBe(item.version + 1);
  });

  it('refuses a reorder that is not the same media', async () => {
    const a = await asset();
    const item = await json(attach(owner, await draft(), { assetId: a.id }));
    expect((await owner.put(`/content/items/${item.id}/assets`, { version: item.version, assetVersionIds: [] })).status).toBe(422);
  });
});

describe('the run log', () => {
  it('keeps the media tools to a neutral line that names a publication only by its id', () => {
    const ITEM = ulid();
    for (const name of ['upload_asset', 'list_assets', 'attach_asset_to_content', 'mcp__ordi__detach_asset_from_content']) expect(isPrivateTool(name), name).toBe(true);
    expect(privateToolLine('upload_asset', { filename: 'secret-launch.png', title: 'Secret launch', brand: 'Solovei' })).toBe('uploaded a media asset');
    expect(privateToolLine('list_assets', { text: 'launch' })).toBe('listed media assets');
    expect(privateToolLine('attach_asset_to_content', { id: ITEM, asset: 'x' })).toBe(`attached media to publication ${ITEM}`);
    expect(privateToolLine('detach_asset_from_content', { id: 'Secret launch' })).toBe('detached media from a publication');
    // A line the worker already wrote is kept as it is.
    expect(privateToolLine('attach_asset_to_content', `attached media to publication ${ITEM}`)).toBe(`attached media to publication ${ITEM}`);
  });
});
