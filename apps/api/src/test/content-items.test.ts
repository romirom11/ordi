/**
 * Content planning, unit U2 (plan 2026-11-30-001): publications and approval.
 *
 * A publication answers to its brand's project, and a guest of that project
 * sees it only from review on (KD3) – on every read path. It moves idea →
 * draft → in review → approved → published, plus paused (KD5); an approved
 * one whose text, account, type, time or target changes falls back to
 * draft. Whoever reviews in the brand's project approves or returns it – a
 * person in the app, an API token, an agent the owner told to (KD6, revised
 * 2026-12-01); someone off the project cannot. Approving freezes a snapshot, and marking
 * published takes that snapshot's hash and refuses a stale one (KD7, R9).
 * The text checks come back as warnings and never block a save (KD9).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { getDb, schema, eq, and, sql } from '@ordi/db';
import { canonicalJson } from '@ordi/shared';
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { processOutboxOnce } from '../workers/relay';

type Req = ReturnType<typeof reqAs>;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Req;
let member: Req;
let guest: Req;
let agent: Req;
let ownerToken: Req;
let acme: string;
let beta: string;
let solovei: string;
let ordi: string;
let xAccount: string;
let linkedinAccount: string;
let ordiAccount: string;
let rubric: string;
let ordiRubric: string;

const PUBLISH_AT = '2026-12-01T09:00:00.000Z';

function bearer(token: string): Req {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const call = (method: string) => (path: string, body?: unknown) =>
    app.request(`/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { get: (p: string) => call('GET')(p), post: call('POST'), patch: call('PATCH'), put: call('PUT'), del: (p: string) => call('DELETE')(p), postForm: () => { throw new Error('not used'); } } as unknown as Req;
}

/** A draft that meets every submit precondition. */
async function readyDraft(by: Req = owner, extra: Record<string, unknown> = {}) {
  const res = await by.post('/content/items', {
    accountId: xAccount, rubricId: rubric, publishAt: PUBLISH_AT, topic: 'Ready', parts: [{ body: 'Calls, analysed.' }], ...extra,
  });
  expect(res.status).toBe(201);
  return json(res);
}

async function inReview(by: Req = owner, extra: Record<string, unknown> = {}) {
  const item = await readyDraft(by, extra);
  const res = await by.post(`/content/items/${item.id}/submit`, { version: item.version });
  expect(res.status).toBe(200);
  return json(res);
}

async function approved(extra: Record<string, unknown> = {}) {
  const item = await inReview(owner, extra);
  const res = await owner.post(`/content/items/${item.id}/approve`, { version: item.version });
  expect(res.status).toBe(200);
  return json(res);
}

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) if ((await processOutboxOnce(100)) === 0) return;
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  member = reqAs(users.member!.cookie);
  guest = reqAs(users.guest!.cookie);
  agent = reqAs(users.agent!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }));
  acme = (await json(owner.post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  beta = (await json(owner.post('/projects', { name: 'Beta', key: 'BET', projectTypeId: type.id }))).id;
  // The guest (a client) and the agent are on Acme only; the member runs Acme.
  for (const key of ['guest', 'agent'] as const) {
    await json(owner.post(`/projects/${acme}/members`, { userId: users[key]!.userId, role: 'member', canWriteTasks: true }));
  }
  await json(owner.post(`/projects/${acme}/members`, { userId: users.member!.userId, role: 'admin', canWriteTasks: true }));
  const { db } = getDb();
  await db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, users.agent!.userId));

  solovei = (await json(owner.post('/content/brands', {
    projectId: acme, name: 'Solovei', bannedSymbols: ['—'], bannedWords: ['revolutionary'], neverMention: ['AgentPass'],
  }))).id;
  ordi = (await json(owner.post('/content/brands', { projectId: beta, name: 'Ordi' }))).id;
  xAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@solovei' }))).id;
  linkedinAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_linkedin', handle: 'Solovei' }))).id;
  ordiAccount = (await json(owner.post(`/content/brands/${ordi}/accounts`, { networkId: 'cnet_x', handle: '@ordi' }))).id;
  rubric = (await json(owner.post(`/content/brands/${solovei}/rubrics`, { name: 'Analytics', targetShare: 40 }))).id;
  ordiRubric = (await json(owner.post(`/content/brands/${ordi}/rubrics`, { name: 'Product' }))).id;

  const minted = await owner.post('/auth/tokens', { name: `t-${ulid()}`, scopes: ['projects.read', 'projects.write'], readOnly: false });
  expect(minted.status).toBe(201);
  ownerToken = bearer((await json(minted)).token);
});

describe('creating and editing a publication', () => {
  it('creates a draft with its parts, the workspace time zone, access flags and a first text version', async () => {
    const res = await owner.post('/content/items', {
      accountId: xAccount, type: 'thread', topic: 'Five lessons', parts: [{ body: '1/ Lessons\nfrom calls' }, { body: '2/ More' }],
    });
    expect(res.status).toBe(201);
    const item = await json(res);
    expect(item).toMatchObject({
      status: 'draft', type: 'thread', returned: false, publishAt: null, timezone: 'Europe/Kyiv',
      brand: { id: solovei, name: 'Solovei', projectId: acme },
      account: { id: xAccount, handle: '@solovei', network: { kind: 'x', charLimit: 280 } },
      parts: [{ body: '1/ Lessons\nfrom calls' }, { body: '2/ More' }],
      warnings: [], snapshot: null, snapshotHash: null,
      // Nothing to review in a draft.
      access: { edit: true, review: false, delete: true, admin: true },
    });
    const versions = (await json(owner.get(`/content/items/${item.id}/versions`))).data;
    expect(versions).toHaveLength(1);
    expect(versions[0].parts).toEqual(item.parts);
  });

  it('returns warnings from create and update, and saves anyway', async () => {
    const long = 'x'.repeat(291);
    const res = await owner.post('/content/items', {
      accountId: xAccount, type: 'thread', parts: [{ body: 'Fine' }, { body: 'Our revolutionary tool — try it' }, { body: long }],
    });
    expect(res.status).toBe(201);
    const item = await json(res);
    expect(item.warnings).toEqual([
      expect.objectContaining({ kind: 'banned_symbol', part: 1, text: '—' }),
      expect.objectContaining({ kind: 'banned_word', part: 1, text: 'revolutionary' }),
      expect.objectContaining({ kind: 'too_long', part: 2, length: 291, limit: 280 }),
    ]);
    const patched = await owner.patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Remember AgentPass?' }] });
    expect(patched.status).toBe(200);
    const after = await json(patched);
    expect(after.parts).toEqual([{ body: 'Remember AgentPass?' }]);
    expect(after.warnings).toEqual([expect.objectContaining({ kind: 'never_mention', part: 0, text: 'AgentPass' })]);
    expect((await json(owner.get(`/content/items/${item.id}`))).warnings).toHaveLength(1);
    // A LinkedIn post has room for what X does not.
    const moved = await json(owner.patch(`/content/items/${item.id}`, { version: after.version, accountId: linkedinAccount, parts: [{ body: long }] }));
    expect(moved.warnings).toEqual([]);
  });

  it('keeps every text in its versions, newest first, and writes none for a change that leaves the text alone', async () => {
    const item = await readyDraft();
    const v2 = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Second' }] }));
    await json(owner.patch(`/content/items/${item.id}`, { version: v2.version, topic: 'Only the topic', parts: [{ body: 'Second' }] }));
    const versions = (await json(owner.get(`/content/items/${item.id}/versions`))).data;
    expect(versions.map((v: any) => v.parts[0].body)).toEqual(['Second', 'Calls, analysed.']);
    expect(versions[0].author).toMatchObject({ id: users.owner!.userId });
  });

  it('refuses an edit against a stale version', async () => {
    const item = await readyDraft();
    expect((await owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'A' })).status).toBe(200);
    expect((await member.patch(`/content/items/${item.id}`, { version: item.version, topic: 'B' })).status).toBe(409);
    expect((await json(owner.get(`/content/items/${item.id}`))).topic).toBe('A');
  });

  it('refuses a rubric or an account of another brand, an archived account, and an assignee off the project', async () => {
    expect((await owner.post('/content/items', { accountId: xAccount, rubricId: ordiRubric })).status).toBe(422);
    const item = await readyDraft();
    expect((await owner.patch(`/content/items/${item.id}`, { version: item.version, accountId: ordiAccount })).status).toBe(422);
    // The guest is not on Beta.
    expect((await owner.post('/content/items', { accountId: ordiAccount, assigneeId: users.guest!.userId })).status).toBe(422);
    const archived = await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_telegram', handle: 'old' }));
    await owner.patch(`/content/accounts/${archived.id}`, { archived: true });
    expect((await owner.post('/content/items', { accountId: archived.id })).status).toBe(422);
  });
});

describe('submitting for review', () => {
  it('names everything that is missing', async () => {
    const item = await json(owner.post('/content/items', { accountId: xAccount, blocker: 'Waiting for the numbers' }));
    const res = await owner.post(`/content/items/${item.id}/submit`, { version: item.version });
    expect(res.status).toBe(422);
    const { error } = await json(res);
    expect(error.details.problems).toEqual([
      'it has no rubric', 'it has no publish time', 'it has no text', 'it is blocked: Waiting for the numbers',
    ]);
    expect((await json(owner.get(`/content/items/${item.id}`))).status).toBe('draft');
  });

  it('counts a part of only spaces as no text', async () => {
    const item = await readyDraft(owner, { parts: [{ body: '   \n ' }] });
    expect((await json(owner.post(`/content/items/${item.id}/submit`, { version: item.version }))).error.details.problems).toEqual(['it has no text']);
  });

  it('needs the target link for a comment and a reply batch', async () => {
    for (const type of ['comment', 'reply_batch']) {
      const item = await readyDraft(owner, { type });
      const res = await owner.post(`/content/items/${item.id}/submit`, { version: item.version });
      expect(res.status).toBe(422);
      expect((await json(res)).error.details.problems).toEqual([expect.stringContaining('needs the link to the post it answers')]);
      const fixed = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, targetUrl: 'https://x.com/prospect/status/1' }));
      expect((await owner.post(`/content/items/${item.id}/submit`, { version: fixed.version })).status).toBe(200);
    }
  });

  it('refuses an archived account or rubric at submit', async () => {
    const extra = await json(owner.post(`/content/brands/${solovei}/rubrics`, { name: 'Temporary' }));
    const item = await readyDraft(owner, { rubricId: extra.id });
    await owner.patch(`/content/rubrics/${extra.id}`, { archived: true });
    expect((await json(owner.post(`/content/items/${item.id}/submit`, { version: item.version }))).error.details.problems).toEqual(['its rubric "Temporary" is archived']);
  });

  it('goes from draft only, and an idea becomes a draft first', async () => {
    const idea = await json(owner.post('/content/items', { accountId: xAccount, status: 'idea', rubricId: rubric, publishAt: PUBLISH_AT, parts: [{ body: 'x' }] }));
    expect(idea.status).toBe('idea');
    expect((await owner.post(`/content/items/${idea.id}/submit`, { version: idea.version })).status).toBe(422);
    const draft = await json(owner.patch(`/content/items/${idea.id}`, { version: idea.version, status: 'draft' }));
    expect(draft.status).toBe('draft');
    const submitted = await json(owner.post(`/content/items/${idea.id}/submit`, { version: draft.version }));
    expect(submitted.status).toBe('in_review');
    expect((await owner.post(`/content/items/${idea.id}/submit`, { version: submitted.version })).status).toBe(422);
  });
});

describe('statuses', () => {
  it('moves idea → draft → in review → approved → published, and published is final', async () => {
    const item = await approved();
    expect(item.status).toBe('approved');
    const done = await json(agent.post(`/content/items/${item.id}/published`, { url: 'https://x.com/solovei/status/1', snapshotHash: item.snapshotHash }));
    expect(done).toMatchObject({ status: 'published', publishedUrl: 'https://x.com/solovei/status/1' });
    expect(done.publishedAt).toEqual(expect.any(String));
    expect(done.access.edit).toBe(false);
    expect((await owner.post(`/content/items/${item.id}/pause`, { version: done.version })).status).toBe(422);
    expect((await owner.patch(`/content/items/${item.id}`, { version: done.version, status: 'draft' })).status).toBe(422);
    expect((await owner.patch(`/content/items/${item.id}`, { version: done.version, parts: [{ body: 'Rewritten' }] })).status).toBe(422);
    // What the snapshot does not hold may still be filed.
    expect((await owner.patch(`/content/items/${item.id}`, { version: done.version, topic: 'Filed' })).status).toBe(200);
  });

  it('moves only along the map: no jump from idea to approved, no status edit to review', async () => {
    const idea = await json(owner.post('/content/items', { accountId: xAccount, status: 'idea' }));
    expect((await owner.post(`/content/items/${idea.id}/approve`, { version: idea.version })).status).toBe(422);
    expect((await owner.patch(`/content/items/${idea.id}`, { version: idea.version, status: 'in_review' })).status).toBe(400);
  });

  it('lets a writer take an item back out of review to draft', async () => {
    const item = await inReview();
    const back = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, status: 'draft' }));
    expect(back.status).toBe('draft');
  });

  it('writes the trail and the events of each step', async () => {
    const item = await approved();
    await json(owner.post(`/content/items/${item.id}/published`, { url: 'https://x.com/solovei/status/2', snapshotHash: item.snapshotHash }));
    const trail = (await json(owner.get(`/content/items/${item.id}/activity`))).data.map((a: any) => a.action);
    expect(trail).toEqual(['published', 'approved', 'submitted', 'created']);
    const { db } = getDb();
    const events = await db.select().from(schema.events).where(eq(schema.events.aggregateId, item.id));
    expect(events.map((e) => e.type).sort()).toEqual(['content.approved', 'content.published', 'content.submitted']);
    expect(events.every((e) => e.aggregateType === 'content_item')).toBe(true);
    expect(events.find((e) => e.type === 'content.approved')!.payload).toMatchObject({ itemId: item.id, brandId: solovei, projectId: acme });
  });
});

describe('an edit to an approved publication', () => {
  it.each([
    ['its text', () => ({ parts: [{ body: 'Changed' }] })],
    ['its account', () => ({ accountId: linkedinAccount })],
    ['its type', () => ({ type: 'quote' })],
    ['its time', () => ({ publishAt: '2026-12-02T09:00:00.000Z' })],
    ['its target', () => ({ targetUrl: 'https://x.com/someone/status/9' })],
  ])('sends it back to draft when %s changes, and says why', async (_label, change) => {
    const item = await approved();
    const res = await owner.patch(`/content/items/${item.id}`, { version: item.version, ...change() });
    expect(res.status).toBe(200);
    const after = await json(res);
    expect(after.status).toBe('draft');
    expect(after.snapshot).toBeNull();
    const trail = (await json(owner.get(`/content/items/${item.id}/activity`))).data;
    const withdrawn = trail.find((a: any) => a.action === 'approval_withdrawn');
    expect(withdrawn.diff).toEqual({ reason: 'changed_after_approval', fields: [Object.keys(change())[0]] });
  });

  it('stays approved when only what the snapshot does not hold changes', async () => {
    const item = await approved();
    const after = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'Renamed', mediaNote: 'A chart' }));
    expect(after.status).toBe('approved');
    expect(after.snapshotHash).toBe(item.snapshotHash);
  });

  it('keeps an item in review in review when edited, but moves its version', async () => {
    const item = await inReview();
    const after = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Edited in review' }] }));
    expect(after.status).toBe('in_review');
    expect(after.version).toBeGreaterThan(item.version);
  });
});

describe('who approves', () => {
  it('lets an API token approve, return and bulk-approve, with the project access a person needs', async () => {
    const one = await inReview();
    const approvedByToken = await ownerToken.post(`/content/items/${one.id}/approve`, { version: one.version });
    expect(approvedByToken.status).toBe(200);
    expect(await json(approvedByToken)).toMatchObject({ status: 'approved', approvedBy: { id: users.owner!.userId }, snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const two = await inReview();
    const returned = await json(ownerToken.post(`/content/items/${two.id}/return`, { version: two.version, comment: 'Fix it' }));
    expect(returned).toMatchObject({ status: 'draft', returned: true });
    const three = await inReview();
    expect(await json(ownerToken.post('/content/items/approve-bulk', { items: [{ id: three.id, version: three.version }] })))
      .toEqual({ approved: [three.id], changed: [], refused: [] });
  });

  it('lets an agent on the project approve and return; the approval and the trail name the agent', async () => {
    const item = await inReview();
    expect((await json(agent.get(`/content/items/${item.id}`))).access.review).toBe(true);
    const ok = await json(agent.post(`/content/items/${item.id}/approve`, { version: item.version }));
    expect(ok).toMatchObject({ status: 'approved', approvedBy: { id: users.agent!.userId } });
    const trail = (await json(owner.get(`/content/items/${item.id}/activity`))).data as any[];
    expect(trail[0]).toMatchObject({ action: 'approved', actorId: users.agent!.userId, actorType: 'agent' });
    // The approval is held to its hash as always: the publisher marks it published with it.
    expect((await agent.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/9', snapshotHash: ok.snapshotHash })).status).toBe(200);
    const other = await inReview();
    expect(await json(agent.post(`/content/items/${other.id}/return`, { version: other.version, comment: 'Shorter' }))).toMatchObject({ status: 'draft', returned: true });
    const bulk = await inReview();
    expect((await json(agent.post('/content/items/approve-bulk', { items: [{ id: bulk.id, version: bulk.version }] }))).approved).toEqual([bulk.id]);
  });

  it('refuses an agent off the brand\'s project, as it would a person', async () => {
    const draft = await json(owner.post('/content/items', { accountId: ordiAccount, rubricId: ordiRubric, publishAt: PUBLISH_AT, topic: 'Beta', parts: [{ body: 'Beta post' }] }));
    const item = await json(owner.post(`/content/items/${draft.id}/submit`, { version: draft.version }));
    expect((await agent.post(`/content/items/${item.id}/approve`, { version: item.version })).status).toBe(404);
    expect((await agent.post(`/content/items/${item.id}/return`, { version: item.version, comment: 'x' })).status).toBe(404);
    expect((await json(agent.post('/content/items/approve-bulk', { items: [{ id: item.id, version: item.version }] }))).refused)
      .toEqual([{ id: item.id, reason: expect.any(String) }]);
    expect((await json(owner.get(`/content/items/${item.id}`))).status).toBe('in_review');
  });

  it('lets an agent create, edit and submit, and mark published', async () => {
    const item = await inReview(agent);
    expect(item.createdBy).toBe(users.agent!.userId);
    const ok = await json(owner.post(`/content/items/${item.id}/approve`, { version: item.version }));
    expect((await agent.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/3', snapshotHash: ok.snapshotHash })).status).toBe(200);
  });

  it('approves against the version the person saw', async () => {
    const item = await inReview();
    await json(agent.patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Agent edit' }] }));
    expect((await owner.post(`/content/items/${item.id}/approve`, { version: item.version })).status).toBe(409);
    expect((await json(owner.get(`/content/items/${item.id}`))).status).toBe('in_review');
  });

  it('re-checks readiness at approval', async () => {
    const item = await inReview();
    const blocked = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, blocker: 'Legal review' }));
    const res = await owner.post(`/content/items/${item.id}/approve`, { version: blocked.version });
    expect(res.status).toBe(422);
    expect((await json(res)).error.details.problems).toEqual(['it is blocked: Legal review']);
  });
});

describe('the approval snapshot', () => {
  it('holds the parts, account with its handle and network, type, time, target and assets, hashed over its canonical JSON', async () => {
    const item = await approved({ type: 'comment', targetUrl: 'https://x.com/prospect/status/7', parts: [{ body: 'One' }, { body: 'Two' }] });
    expect(item.snapshot).toEqual({
      accountId: xAccount, accountHandle: '@solovei', networkId: 'cnet_x',
      type: 'comment', publishAt: PUBLISH_AT, targetUrl: 'https://x.com/prospect/status/7',
      parts: [{ body: 'One' }, { body: 'Two' }], assets: [],
    });
    expect(item.snapshotHash).toBe(createHash('sha256').update(canonicalJson(item.snapshot)).digest('hex'));
    expect(item.approvedBy).toMatchObject({ id: users.owner!.userId });
    const { db } = getDb();
    const [row] = await db.select().from(schema.contentItemApprovals).where(eq(schema.contentItemApprovals.itemId, item.id));
    expect(row).toMatchObject({ snapshotHash: item.snapshotHash, approverId: users.owner!.userId });
  });
});

describe('bulk approval', () => {
  it('approves what is unchanged and in review, lists what changed, and refuses the rest with why', async () => {
    const a = await inReview();
    const b = await inReview();
    const c = await inReview();
    const draft = await readyDraft();
    const other = await inReview(owner, { accountId: ordiAccount, rubricId: ordiRubric });
    // An agent edits b a minute before the person says "yes".
    await json(agent.patch(`/content/items/${b.id}`, { version: b.version, parts: [{ body: 'Late agent edit' }] }));
    const missing = ulid();
    const res = await member.post('/content/items/approve-bulk', {
      items: [a, b, c, draft, other].map((i) => ({ id: i.id, version: i.version })).concat([{ id: missing, version: 1 }]),
    });
    expect(res.status).toBe(200);
    const out = await json(res);
    expect(out.approved).toEqual([a.id, c.id]);
    expect(out.changed).toEqual([b.id]);
    // The member only reads Beta, a project they are not on.
    expect(out.refused).toEqual([
      { id: draft.id, reason: 'It is draft, not in review' },
      { id: other.id, reason: expect.stringContaining('needs member rights') },
      { id: missing, reason: 'Publication not found' },
    ]);
    const statuses = await Promise.all([a, b, c, draft, other].map(async (i) => (await json(owner.get(`/content/items/${i.id}`))).status));
    expect(statuses).toEqual(['approved', 'in_review', 'approved', 'draft', 'in_review']);
  });
});

describe('returning with a correction', () => {
  it('needs a comment, moves the item to draft, marks it returned, and keeps the comment as a review', async () => {
    const item = await inReview(owner, { assigneeId: users.member!.userId });
    expect((await owner.post(`/content/items/${item.id}/return`, { version: item.version, comment: '   ' })).status).toBe(400);
    expect((await owner.post(`/content/items/${item.id}/return`, { version: item.version })).status).toBe(400);
    const res = await owner.post(`/content/items/${item.id}/return`, { version: item.version, comment: 'Drop the second sentence.\nAnd cite the source.' });
    expect(res.status).toBe(200);
    const back = await json(res);
    expect(back).toMatchObject({ status: 'draft', returned: true });
    const comments = (await json(owner.get(`/content/items/${item.id}/comments`))).data;
    expect(comments).toEqual([expect.objectContaining({ kind: 'review', authorId: users.owner!.userId })]);
    expect(JSON.stringify(comments[0].body)).toContain('Drop the second sentence.');
    // The next submit clears the mark.
    const again = await json(owner.post(`/content/items/${item.id}/submit`, { version: back.version }));
    expect(again).toMatchObject({ status: 'in_review', returned: false });
  });

  it('tells the assignee and the creator in their notifications, not the person who returned it', async () => {
    const item = await inReview(agent, { assigneeId: users.member!.userId, topic: 'Funnel thread' });
    await json(owner.post(`/content/items/${item.id}/return`, { version: item.version, comment: 'Shorter, please' }));
    await drain();
    const { db } = getDb();
    const rows = await db.select().from(schema.notifications).where(eq(schema.notifications.type, 'content.returned'));
    const mine = rows.filter((r) => (r.payload as any).itemId === item.id);
    // The agent created it, but an agent has no bell; the owner returned it.
    expect(mine.map((r) => r.userId)).toEqual([users.member!.userId]);
    expect(mine[0]!.entityRef).toBe('Solovei');
    expect(mine[0]!.payload).toMatchObject({ title: 'Funnel thread', projectId: acme });
    const bell = (await json(member.get('/notifications'))).data;
    expect(bell.some((n: any) => n.type === 'content.returned' && n.payload.itemId === item.id)).toBe(true);
  });

  it('also returns an approved publication', async () => {
    const item = await approved();
    const back = await json(owner.post(`/content/items/${item.id}/return`, { version: item.version, comment: 'Client changed their mind' }));
    expect(back).toMatchObject({ status: 'draft', returned: true, snapshot: null });
  });
});

describe('marking published', () => {
  it('refuses a stale hash once the text changed, and takes the new one after approval again', async () => {
    const item = await approved();
    const oldHash = item.snapshotHash;
    const wrong = await agent.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/1', snapshotHash: 'a'.repeat(64) });
    expect(wrong.status).toBe(409);
    expect((await json(wrong)).error.message).toContain('changed since it was approved');
    // The Lead tweaks the approved post: it goes back to draft.
    const edited = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Tweaked' }] }));
    const draftTry = await agent.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/1', snapshotHash: oldHash });
    expect(draftTry.status).toBe(409);
    expect((await json(draftTry)).error.message).toContain('changed since it was approved');
    // Approved again: the old hash still does not pass, the new one does.
    const submitted = await json(owner.post(`/content/items/${item.id}/submit`, { version: edited.version }));
    const again = await json(owner.post(`/content/items/${item.id}/approve`, { version: submitted.version }));
    expect(again.snapshotHash).not.toBe(oldHash);
    expect(again.snapshot.parts).toEqual([{ body: 'Tweaked' }]);
    expect((await agent.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/1', snapshotHash: oldHash })).status).toBe(409);
    const ok = await ownerToken.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/1', snapshotHash: again.snapshotHash });
    expect(ok.status).toBe(200);
    expect((await json(ok)).status).toBe('published');
    expect((await agent.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/1', snapshotHash: again.snapshotHash })).status).toBe(409);
  });

  it('refuses a guest and a link that is not http(s)', async () => {
    const item = await approved();
    expect((await guest.post(`/content/items/${item.id}/published`, { url: 'https://x.com/s/1', snapshotHash: item.snapshotHash })).status).toBe(403);
    expect((await owner.post(`/content/items/${item.id}/published`, { url: 'javascript:alert(1)', snapshotHash: item.snapshotHash })).status).toBe(400);
  });
});

describe('pause and resume', () => {
  it('remembers the status it left and resumes to it', async () => {
    const item = await inReview();
    const paused = await json(owner.post(`/content/items/${item.id}/pause`, { version: item.version }));
    expect(paused).toMatchObject({ status: 'paused', pausedFrom: 'in_review' });
    expect((await owner.post(`/content/items/${item.id}/pause`, { version: paused.version })).status).toBe(422);
    expect((await owner.post(`/content/items/${item.id}/approve`, { version: paused.version })).status).toBe(422);
    const resumed = await json(owner.post(`/content/items/${item.id}/resume`, { version: paused.version }));
    expect(resumed).toMatchObject({ status: 'in_review', pausedFrom: null });
    expect((await owner.post(`/content/items/${item.id}/resume`, { version: resumed.version })).status).toBe(422);
  });

  it('resumes an approved publication to draft when what was approved changed while it was paused', async () => {
    const item = await approved();
    const paused = await json(owner.post(`/content/items/${item.id}/pause`, { version: item.version }));
    expect(paused.snapshotHash).toBe(item.snapshotHash);
    const edited = await json(owner.patch(`/content/items/${item.id}`, { version: paused.version, publishAt: '2026-12-05T09:00:00.000Z' }));
    expect(edited).toMatchObject({ status: 'paused', pausedFrom: 'draft' });
    expect((await json(owner.post(`/content/items/${item.id}/resume`, { version: edited.version }))).status).toBe('draft');
  });

  it('resumes an untouched approved publication to approved, with its snapshot', async () => {
    const item = await approved();
    const paused = await json(agent.post(`/content/items/${item.id}/pause`, { version: item.version }));
    const resumed = await json(agent.post(`/content/items/${item.id}/resume`, { version: paused.version }));
    expect(resumed).toMatchObject({ status: 'approved', snapshotHash: item.snapshotHash });
  });
});

describe('duplicating to another account', () => {
  it('creates a linked draft sibling with the same text', async () => {
    const source = await approved({ parts: [{ body: 'Cross-post me' }] });
    const res = await owner.post(`/content/items/${source.id}/duplicate`, { accountId: linkedinAccount });
    expect(res.status).toBe(201);
    const copy = await json(res);
    expect(copy).toMatchObject({
      status: 'draft', siblingOf: source.id, account: { id: linkedinAccount }, parts: [{ body: 'Cross-post me' }],
      rubric: { id: rubric }, publishAt: PUBLISH_AT, externalKey: null,
    });
    expect(copy.id).not.toBe(source.id);
    // A copy of the copy points at the same first one.
    const third = await json(owner.post(`/content/items/${copy.id}/duplicate`, { accountId: xAccount }));
    expect(third.siblingOf).toBe(source.id);
    const trail = (await json(owner.get(`/content/items/${copy.id}/activity`))).data;
    expect(trail[0]).toMatchObject({ action: 'created', diff: { duplicatedFrom: source.id } });
  });

  it('drops the rubric and assignee for another brand\'s account, and needs a writer of that brand', async () => {
    const source = await readyDraft(owner, { assigneeId: users.agent!.userId });
    const copy = await json(owner.post(`/content/items/${source.id}/duplicate`, { accountId: ordiAccount }));
    expect(copy).toMatchObject({ brand: { id: ordi }, rubric: null, assignee: null });
    // The agent is not on Beta.
    expect((await agent.post(`/content/items/${source.id}/duplicate`, { accountId: ordiAccount })).status).toBe(404);
  });
});

describe('one publication for several accounts', () => {
  const both = (extra: Record<string, unknown> = {}) => owner.post('/content/items', {
    accountId: xAccount, topic: 'Launch', rubricId: rubric, publishAt: PUBLISH_AT, type: 'thread', externalKey: `multi-${ulid()}`,
    parts: [{ body: 'One' }, { body: 'Two' }], also: [{ accountId: linkedinAccount, type: 'post', parts: [{ body: 'One and two' }] }], ...extra,
  });

  it('creates a linked version for each account, each with its own text', async () => {
    const first = await json(await both());
    expect(first).toMatchObject({
      siblingOf: null, account: { id: xAccount },
      siblings: [{ account: { id: linkedinAccount }, type: 'post', status: 'draft', version: 1, sameText: false, access: { edit: true } }],
    });
    const other = await json(owner.get(`/content/items/${first.siblings[0].id}`));
    expect(other).toMatchObject({
      siblingOf: first.id, topic: 'Launch', rubric: { id: rubric }, publishAt: PUBLISH_AT, externalKey: null, parts: [{ body: 'One and two' }],
      siblings: [{ id: first.id, type: 'thread' }],
    });
    const trail = (await json(owner.get(`/content/items/${other.id}/activity`))).data;
    expect(trail[0]).toMatchObject({ action: 'created', diff: { versionOf: first.id } });
    // Left without its own text, a version takes the first one's.
    const same = await json(await both({ also: [{ accountId: linkedinAccount }] }));
    expect(same.siblings).toMatchObject([{ type: 'thread', sameText: true }]);
  });

  it('writes none when one account is refused', async () => {
    const count = async () => (await getDb().db.select({ id: schema.contentItems.id }).from(schema.contentItems)).length;
    const before = await count();
    expect((await both({ also: [{ accountId: ordiAccount }] })).status).toBe(422);
    expect((await both({ also: [{ accountId: xAccount }] })).status).toBe(422);
    expect((await both({ also: [{ accountId: linkedinAccount }, { accountId: 'nope' }] })).status).toBe(404);
    // The agent is not on Beta: its account answers as one that does not exist.
    const asked = async (accountId: string) => {
      const res = await agent.post('/content/items', { accountId: xAccount, also: [{ accountId }] });
      return { status: res.status, body: await json(res) };
    };
    expect(await asked(ordiAccount)).toEqual(await asked('nope'));
    expect(await count()).toBe(before);
  });

  it('keeps review and approval apart: approving one leaves the other a draft', async () => {
    const first = await json(await both());
    const sent = await json(owner.post(`/content/items/${first.id}/submit`, { version: first.version }));
    const done = await json(owner.post(`/content/items/${first.id}/approve`, { version: sent.version }));
    expect(done).toMatchObject({ status: 'approved', siblings: [{ status: 'draft' }] });
    // Writing to the other withdraws nothing here.
    const [other] = done.siblings;
    expect((await owner.patch(`/content/items/${other.id}`, { version: other.version, parts: [{ body: 'New' }] })).status).toBe(200);
    expect(await json(owner.get(`/content/items/${first.id}`))).toMatchObject({ status: 'approved', snapshotHash: done.snapshotHash });
  });

  it('shows a reader only the versions they may see', async () => {
    const first = await json(await both());
    const sent = await json(owner.post(`/content/items/${first.id}/submit`, { version: first.version }));
    // A guest reads what is in review; the other version is still a draft.
    expect(await json(guest.get(`/content/items/${sent.id}`))).toMatchObject({ status: 'in_review', siblings: [] });
    // One on a brand the agent is not on, and one deleted since, are not listed.
    await owner.post(`/content/items/${first.id}/duplicate`, { accountId: ordiAccount });
    expect((await json(owner.get(`/content/items/${first.id}`))).siblings).toHaveLength(2);
    expect((await json(agent.get(`/content/items/${first.id}`))).siblings).toHaveLength(1);
    await owner.del(`/content/items/${first.siblings[0].id}`);
    expect((await json(agent.get(`/content/items/${first.id}`))).siblings).toEqual([]);
  });
});

describe('external keys', () => {
  it('are unique per brand among live publications', async () => {
    const key = `import-${ulid()}`;
    const first = await json(owner.post('/content/items', { accountId: xAccount, externalKey: key }));
    const dup = await owner.post('/content/items', { accountId: linkedinAccount, externalKey: key });
    expect(dup.status).toBe(422);
    expect((await json(dup)).error.message).toContain(key);
    // Another brand may use the same key.
    expect((await owner.post('/content/items', { accountId: ordiAccount, externalKey: key })).status).toBe(201);
    // So may an edit, only to a key nobody else holds.
    const other = await json(owner.post('/content/items', { accountId: xAccount, externalKey: `${key}-b` }));
    expect((await owner.patch(`/content/items/${other.id}`, { version: other.version, externalKey: key })).status).toBe(422);
    // A deleted publication frees its key.
    expect((await owner.del(`/content/items/${first.id}`)).status).toBe(200);
    expect((await owner.post('/content/items', { accountId: xAccount, externalKey: key })).status).toBe(201);
  });
});

describe('deleting', () => {
  it('lets the creator delete their own idea or draft, and a project admin anything', async () => {
    const own = await json(agent.post('/content/items', { accountId: xAccount }));
    const ownInReview = await inReview(agent);
    const owners = await json(owner.post('/content/items', { accountId: xAccount }));
    expect((await agent.del(`/content/items/${owners.id}`)).status).toBe(403);
    expect((await agent.del(`/content/items/${ownInReview.id}`)).status).toBe(403);
    expect((await agent.del(`/content/items/${own.id}`)).status).toBe(200);
    expect((await owner.get(`/content/items/${own.id}`)).status).toBe(404);
    expect((await member.del(`/content/items/${ownInReview.id}`)).status).toBe(200);
  });

  it('refuses a delete sent with a version the publication has moved past', async () => {
    const item = await readyDraft();
    const edited = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'Edited meanwhile' }));
    expect(edited.version).toBe(item.version + 1);
    const stale = await owner.del(`/content/items/${item.id}?version=${item.version}`);
    expect(stale.status).toBe(409);
    expect((await owner.get(`/content/items/${item.id}`)).status).toBe(200);
    expect((await owner.del(`/content/items/${item.id}?version=0`)).status).toBe(400);
    expect((await owner.del(`/content/items/${item.id}?version=${edited.version}`)).status).toBe(200);
    expect((await owner.get(`/content/items/${item.id}`)).status).toBe(404);
  });
});

describe('comments', () => {
  it('posts a comment, and tells the people it mentions who may see the publication', async () => {
    const draft = await readyDraft();
    const mention = (id: string) => ({ type: 'mention', attrs: { id, label: 'x' } });
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Look ' }, mention(users.member!.userId), mention(users.guest!.userId)] }] };
    const res = await owner.post(`/content/items/${draft.id}/comments`, { body: doc });
    expect(res.status).toBe(201);
    await drain();
    const { db } = getDb();
    const rows = (await db.select().from(schema.notifications).where(eq(schema.notifications.type, 'content.mentioned')))
      .filter((r) => (r.payload as any).itemId === draft.id);
    // The guest is on the project, but a draft is not theirs to see.
    expect(rows.map((r) => r.userId)).toEqual([users.member!.userId]);
    const comments = (await json(owner.get(`/content/items/${draft.id}/comments`))).data;
    expect(comments).toEqual([expect.objectContaining({ kind: 'comment', authorId: users.owner!.userId })]);
  });

  it('says on the card whether the reader may comment, as the comments route decides', async () => {
    // A project viewer reads the publication and its thread but may not write in it.
    await json(owner.post(`/projects/${acme}/members`, { userId: users.sales!.userId, role: 'viewer', canWriteTasks: false }));
    const viewer = reqAs(users.sales!.cookie);
    const item = await inReview(owner, { topic: 'Comment flags' });
    for (const [who, may] of [[owner, true], [guest, true], [viewer, false]] as const) {
      const card = await json(who.get(`/content/items/${item.id}`));
      expect(card.access.comment).toBe(may);
      expect((await who.get(`/content/items/${item.id}/comments`)).status).toBe(200);
      expect((await who.post(`/content/items/${item.id}/comments`, { body: 'A note' })).status).toBe(may ? 201 : 403);
    }
  });

  it('takes plain text and refuses an empty comment', async () => {
    const item = await readyDraft();
    expect((await owner.post(`/content/items/${item.id}/comments`, { body: 'Plain text' })).status).toBe(201);
    expect((await owner.post(`/content/items/${item.id}/comments`, { body: { type: 'doc', content: [] } })).status).toBe(400);
  });
});

describe('the version an action takes', () => {
  it('needs the version the caller saw on submit, pause and resume, and refuses a stale one', async () => {
    const item = await readyDraft();
    for (const action of ['submit', 'pause']) {
      expect((await owner.post(`/content/items/${item.id}/${action}`, {})).status).toBe(400);
      expect((await owner.post(`/content/items/${item.id}/${action}`)).status).toBe(400);
    }
    const edited = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'Moved on' }));
    expect((await owner.post(`/content/items/${item.id}/submit`, { version: item.version })).status).toBe(409);
    expect((await owner.post(`/content/items/${item.id}/pause`, { version: item.version })).status).toBe(409);
    const paused = await json(owner.post(`/content/items/${item.id}/pause`, { version: edited.version }));
    expect((await owner.post(`/content/items/${item.id}/resume`, {})).status).toBe(400);
    expect((await owner.post(`/content/items/${item.id}/resume`, { version: edited.version })).status).toBe(409);
    expect((await json(owner.post(`/content/items/${item.id}/resume`, { version: paused.version }))).status).toBe('draft');
  });
});

describe('the rubric from review on', () => {
  it('cannot be cleared from a publication in review, approved, published, or paused from one of those', async () => {
    const clear = (i: { id: string; version: number }) => owner.patch(`/content/items/${i.id}`, { version: i.version, rubricId: null });
    const review = await inReview();
    const ok = await approved();
    const inRev = await inReview();
    const pausedFromReview = await json(owner.post(`/content/items/${inRev.id}/pause`, { version: inRev.version }));
    const appr = await approved();
    const pausedFromApproved = await json(owner.post(`/content/items/${appr.id}/pause`, { version: appr.version }));
    const pub = await approved();
    const published = await json(owner.post(`/content/items/${pub.id}/published`, { url: 'https://x.com/s/r', snapshotHash: pub.snapshotHash }));
    for (const i of [review, ok, pausedFromReview, pausedFromApproved, published]) {
      const res = await clear(i);
      expect(res.status).toBe(422);
      expect((await json(res)).error.details).toMatchObject({ field: 'rubricId' });
      expect((await json(owner.get(`/content/items/${i.id}`))).rubric).toMatchObject({ id: rubric });
    }
  });

  it('can be cleared on an idea, a draft, one paused from draft, or in the same edit that takes it back to draft', async () => {
    const draft = await readyDraft();
    expect((await json(owner.patch(`/content/items/${draft.id}`, { version: draft.version, rubricId: null }))).rubric).toBeNull();
    const d2 = await readyDraft();
    const paused = await json(owner.post(`/content/items/${d2.id}/pause`, { version: d2.version }));
    expect((await owner.patch(`/content/items/${d2.id}`, { version: paused.version, rubricId: null })).status).toBe(200);
    const review = await inReview();
    const back = await json(owner.patch(`/content/items/${review.id}`, { version: review.version, status: 'draft', rubricId: null }));
    expect(back).toMatchObject({ status: 'draft', rubric: null });
  });

  it('is judged on where the edit leaves it: a text change that sends an approved one to draft may clear it', async () => {
    const item = await approved();
    const res = await owner.patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'New' }], rubricId: null });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ status: 'draft', rubric: null });
  });
});

describe('a brand without rubrics', () => {
  it('sends a publication to review and out without one, and holds the next to a rubric once the brand has one', async () => {
    const brand = await json(owner.post('/content/brands', {
      projectId: beta, name: 'Plain', accounts: [{ networkId: 'cnet_x', handle: '@plain' }],
    }));
    const post = () => json(owner.post('/content/items', { accountId: brand.accounts[0].id, publishAt: PUBLISH_AT, parts: [{ body: 'Hello.' }] }));
    const first = await post();
    const review = await json(owner.post(`/content/items/${first.id}/submit`, { version: first.version }));
    expect(review).toMatchObject({ status: 'in_review', rubric: null });
    // Editing it in review is not refused for the rubric it never had.
    const edited = await json(owner.patch(`/content/items/${first.id}`, { version: review.version, topic: 'Greeting' }));
    expect(edited).toMatchObject({ status: 'in_review', topic: 'Greeting' });
    const ok = await json(owner.post(`/content/items/${first.id}/approve`, { version: edited.version }));
    expect(ok).toMatchObject({ status: 'approved', snapshotHash: expect.any(String) });

    await json(owner.post(`/content/brands/${brand.id}/rubrics`, { name: 'General' }));
    const second = await post();
    const refused = await owner.post(`/content/items/${second.id}/submit`, { version: second.version });
    expect(refused.status).toBe(422);
    expect((await json(refused)).error.details.problems).toEqual(['it has no rubric']);
  });
});

describe('an edit to the account a publication goes out from', () => {
  it('pins the handle and the network in the snapshot, and withdraws the approvals on it when either changes', async () => {
    const account = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@dest' }))).id;
    const ok = await approved({ accountId: account });
    expect(ok.snapshot).toMatchObject({ accountId: account, accountHandle: '@dest', networkId: 'cnet_x' });
    const review = await inReview(owner, { accountId: account });
    const paused0 = await approved({ accountId: account });
    const paused = await json(owner.post(`/content/items/${paused0.id}/pause`, { version: paused0.version }));
    const unrelated = await approved();

    // A change that is not where it goes out leaves the approvals alone.
    expect((await owner.patch(`/content/accounts/${account}`, { url: 'https://x.com/dest' })).status).toBe(200);
    expect((await json(owner.get(`/content/items/${ok.id}`))).status).toBe('approved');

    expect((await owner.patch(`/content/accounts/${account}`, { handle: '@dest_renamed' })).status).toBe(200);
    const after = await json(owner.get(`/content/items/${ok.id}`));
    expect(after).toMatchObject({ status: 'draft', snapshot: null });
    const trail = (await json(owner.get(`/content/items/${ok.id}/activity`))).data;
    expect(trail.find((a: any) => a.action === 'approval_withdrawn').diff).toEqual({ reason: 'account_changed', accountId: account, fields: ['handle'] });
    expect((await json(owner.get(`/content/items/${paused.id}`)))).toMatchObject({ status: 'paused', pausedFrom: 'draft' });
    expect((await json(owner.get(`/content/items/${unrelated.id}`))).status).toBe('approved');

    // The publisher's old hash is refused, and so is an approval of what the person saw before.
    const pub = await agent.post(`/content/items/${ok.id}/published`, { url: 'https://x.com/s/a', snapshotHash: ok.snapshotHash });
    expect(pub.status).toBe(409);
    expect((await json(pub)).error.message).toContain('changed since it was approved');
    const bulk = await json(owner.post('/content/items/approve-bulk', { items: [{ id: ok.id, version: ok.version }, { id: review.id, version: review.version }] }));
    expect(bulk).toEqual({ approved: [], changed: [ok.id, review.id], refused: [] });
    expect((await owner.post(`/content/items/${review.id}/approve`, { version: review.version })).status).toBe(409);
    const reviewNow = await json(owner.get(`/content/items/${review.id}`));
    expect(reviewNow.status).toBe('in_review');
    expect((await json(owner.get(`/content/items/${review.id}/activity`))).data[0]).toMatchObject({ action: 'account_changed', diff: { fields: ['handle'] } });

    // Approved again, the snapshot pins the new handle; a network change withdraws it in turn.
    const again = await json(owner.post(`/content/items/${review.id}/approve`, { version: reviewNow.version }));
    expect(again.snapshot).toMatchObject({ accountHandle: '@dest_renamed', networkId: 'cnet_x' });
    expect(again.snapshotHash).not.toBe(ok.snapshotHash);
    expect((await owner.patch(`/content/accounts/${account}`, { networkId: 'cnet_linkedin' })).status).toBe(200);
    expect((await json(owner.get(`/content/items/${review.id}`))).status).toBe('draft');
    expect((await agent.post(`/content/items/${review.id}/published`, { url: 'https://x.com/s/b', snapshotHash: again.snapshotHash })).status).toBe(409);
    const withdrawn = (await json(owner.get(`/content/items/${review.id}/activity`))).data.find((a: any) => a.action === 'approval_withdrawn');
    expect(withdrawn.diff).toEqual({ reason: 'account_changed', accountId: account, fields: ['networkId'] });
  });
});

describe('deleting under a race', () => {
  it('refuses when the publication moved between the check and the write', async () => {
    const own = await readyDraft(agent);
    const { db } = getDb();
    let pending: Promise<Response> | undefined;
    await db.transaction(async (tx) => {
      // Someone submits it and has not committed yet: the row is locked.
      await tx.update(schema.contentItems).set({ status: 'in_review' }).where(eq(schema.contentItems.id, own.id));
      // The creator deletes their draft: the check reads the committed draft, the write waits on the row.
      pending = Promise.resolve(agent.del(`/content/items/${own.id}`));
      for (let i = 0; i < 250; i++) {
        const rows = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`);
        if ([...rows].length) break;
        await new Promise((r) => setTimeout(r, 20));
      }
    });
    const res = await pending!;
    expect(res.status).toBe(409);
    expect((await json(owner.get(`/content/items/${own.id}`))).status).toBe('in_review');
  });
});

describe('the bell', () => {
  it('hides a content notification once its reader can no longer see the publication', async () => {
    const brand = (await json(owner.post('/content/brands', { projectId: acme, name: `Bell ${ulid()}` }))).id;
    const account = (await json(owner.post(`/content/brands/${brand}/accounts`, { networkId: 'cnet_x', handle: '@bell' }))).id;
    const r = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Bell' }))).id;
    const mention = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Please look ' }, { type: 'mention', attrs: { id: users.guest!.userId, label: 'g' } }] }] };
    const bell = async () => {
      const out = await json(guest.get('/notifications'));
      return { ids: (out.data as any[]).filter((n) => n.type === 'content.mentioned').map((n) => n.payload.itemId), unread: out.unread as number };
    };
    const start = await bell();

    const first = await inReview(owner, { accountId: account, rubricId: r });
    const second = await inReview(owner, { accountId: account, rubricId: r });
    for (const i of [first, second]) await json(owner.post(`/content/items/${i.id}/comments`, { body: mention }));
    await drain();
    const shown = await bell();
    expect(shown.ids).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(shown.unread).toBe(start.unread + 2);

    // Back to draft: out of the guest's sight, and out of their bell and its count.
    await json(owner.post(`/content/items/${first.id}/return`, { version: first.version, comment: 'Not yet' }));
    const afterReturn = await bell();
    expect(afterReturn.ids).not.toContain(first.id);
    expect(afterReturn.ids).toContain(second.id);
    expect(afterReturn.unread).toBe(start.unread + 1);

    // The brand moves to a project the guest is not on: gone too.
    const b = await json(owner.get(`/content/brands/${brand}`));
    expect((await owner.patch(`/content/brands/${brand}`, { projectId: beta, version: b.version })).status).toBe(200);
    const afterMove = await bell();
    expect(afterMove.ids).not.toContain(second.id);
    expect(afterMove.unread).toBe(start.unread);
  });
});

describe('who sees a publication', () => {
  let byStatus: Record<string, { id: string }>;
  let hidden: string[];
  let shown: string[];
  let betaItem: { id: string };

  beforeAll(async () => {
    const idea = await json(owner.post('/content/items', { accountId: xAccount, status: 'idea', topic: 'G-idea' }));
    const draft = await readyDraft(owner, { topic: 'G-draft' });
    const review = await inReview(owner, { topic: 'G-review' });
    const ok = await approved({ topic: 'G-approved' });
    const pub = await approved({ topic: 'G-published' });
    await json(owner.post(`/content/items/${pub.id}/published`, { url: 'https://x.com/s/9', snapshotHash: pub.snapshotHash }));
    const pausedDraft = await readyDraft(owner, { topic: 'G-paused-draft' });
    await json(owner.post(`/content/items/${pausedDraft.id}/pause`, { version: pausedDraft.version }));
    const pausedReview = await inReview(owner, { topic: 'G-paused-review' });
    await json(owner.post(`/content/items/${pausedReview.id}/pause`, { version: pausedReview.version }));
    byStatus = { idea, draft, review, approved: ok, published: pub, pausedDraft, pausedReview };
    for (const i of Object.values(byStatus)) await owner.post(`/content/items/${i.id}/comments`, { body: 'Internal note' });
    hidden = [idea.id, draft.id, pausedDraft.id];
    shown = [review.id, ok.id, pub.id, pausedReview.id];
    betaItem = await inReview(owner, { accountId: ordiAccount, rubricId: ordiRubric, topic: 'G-beta' });
  });

  it('lists to a guest only what reached review, of their projects only', async () => {
    const list = (await json(guest.get('/content/items?undated=1&limit=2000'))).data as any[];
    const topics = new Set(list.map((i) => i.topic));
    for (const t of ['G-review', 'G-approved', 'G-published', 'G-paused-review']) expect(topics).toContain(t);
    for (const t of ['G-idea', 'G-draft', 'G-paused-draft', 'G-beta']) expect(topics).not.toContain(t);
    expect(list.every((i) => ['in_review', 'approved', 'published'].includes(i.status === 'paused' ? i.pausedFrom : i.status))).toBe(true);
    expect(list.every((i) => i.brand.projectId === acme)).toBe(true);
    // A status filter cannot reach past the rule.
    expect((await json(guest.get('/content/items?status=idea,draft&undated=1'))).data).toEqual([]);
  });

  it('answers 404 to a guest on every read path of an idea, a draft, or one paused from draft', async () => {
    for (const id of hidden) {
      for (const path of ['', '/versions', '/comments', '/activity']) {
        expect((await guest.get(`/content/items/${id}${path}`)).status).toBe(404);
      }
    }
  });

  it('serves a guest every read path of what reached review, without the rubric or the warnings', async () => {
    for (const id of shown) {
      const card = await json(guest.get(`/content/items/${id}`));
      expect(card).not.toHaveProperty('rubric');
      expect(card).not.toHaveProperty('warnings');
      expect(card.access).toMatchObject({ edit: false, delete: false, admin: false });
      for (const path of ['/versions', '/comments', '/activity']) {
        expect((await guest.get(`/content/items/${id}${path}`)).status).toBe(200);
      }
      // The text's history and the trail are the team's: an empty list.
      expect((await json(guest.get(`/content/items/${id}/versions`))).data).toEqual([]);
      expect((await json(guest.get(`/content/items/${id}/activity`))).data).toEqual([]);
      expect((await json(owner.get(`/content/items/${id}/versions`))).data.length).toBeGreaterThan(0);
    }
  });

  it('shows a guest only the comments made from the first submit on', async () => {
    const item = await readyDraft(owner, { topic: 'G-history' });
    await json(owner.post(`/content/items/${item.id}/comments`, { body: 'Drafting note: client hates emoji' }));
    const submitted = await json(owner.post(`/content/items/${item.id}/submit`, { version: item.version }));
    await json(owner.post(`/content/items/${item.id}/comments`, { body: 'Ready for you' }));
    const text = async (by: Req) => ((await json(by.get(`/content/items/${item.id}/comments`))).data as any[]).map((c) => JSON.stringify(c.body));
    expect((await text(guest)).length).toBe(1);
    expect((await text(guest))[0]).toContain('Ready for you');
    expect((await text(owner)).length).toBe(2);
    // Returned and submitted again: the start stays the first submit.
    const back = await json(owner.post(`/content/items/${item.id}/return`, { version: submitted.version, comment: 'One more pass' }));
    await json(owner.post(`/content/items/${item.id}/comments`, { body: 'Second draft note' }));
    await json(owner.post(`/content/items/${item.id}/submit`, { version: back.version }));
    const after = await text(guest);
    expect(after).toHaveLength(3);
    expect(after.join()).not.toContain('client hates emoji');
  });

  it('answers 404 to a guest for every publication of a project they are not on', async () => {
    for (const path of ['', '/versions', '/comments', '/activity']) {
      expect((await guest.get(`/content/items/${betaItem.id}${path}`)).status).toBe(404);
    }
    expect((await guest.post(`/content/items/${betaItem.id}/approve`, { version: 1 })).status).toBe(404);
  });

  it('lets a guest approve, return and comment on what is in review, but never edit', async () => {
    const item = await inReview();
    expect((await guest.patch(`/content/items/${item.id}`, { version: item.version, topic: 'x' })).status).toBe(403);
    expect((await guest.post(`/content/items/${item.id}/pause`, { version: item.version })).status).toBe(403);
    expect((await guest.post('/content/items', { accountId: xAccount })).status).toBe(403);
    expect((await guest.post(`/content/items/${item.id}/comments`, { body: 'Looks good' })).status).toBe(201);
    expect((await json(guest.get(`/content/items/${item.id}`))).access.review).toBe(true);
    const ok = await guest.post(`/content/items/${item.id}/approve`, { version: item.version });
    expect(ok.status).toBe(200);
    const after = await json(ok);
    expect(after.approvedBy).toMatchObject({ id: users.guest!.userId });
    const back = await guest.post(`/content/items/${item.id}/return`, { version: after.version, comment: 'Actually, change the date' });
    expect(back.status).toBe(200);
    // Returned to draft: out of the guest's sight, so the answer is a receipt, not the draft.
    expect(await json(back)).toEqual({ ok: true, id: item.id, status: 'draft' });
    expect((await guest.get(`/content/items/${item.id}`)).status).toBe(404);
    // A person who still sees it gets the card.
    const again = await json(owner.post(`/content/items/${item.id}/submit`, { version: (await json(owner.get(`/content/items/${item.id}`))).version }));
    const ownerBack = await json(owner.post(`/content/items/${item.id}/return`, { version: again.version, comment: 'Once more' }));
    expect(ownerBack).toMatchObject({ id: item.id, status: 'draft', parts: expect.any(Array) });
  });

  it('shows the owner and the agent everything of their projects', async () => {
    const ownerTopics = new Set(((await json(owner.get('/content/items?undated=1&limit=2000'))).data as any[]).map((i) => i.topic));
    for (const t of ['G-idea', 'G-draft', 'G-paused-draft', 'G-beta']) expect(ownerTopics).toContain(t);
    const agentTopics = new Set(((await json(agent.get('/content/items?undated=1&limit=2000'))).data as any[]).map((i) => i.topic));
    expect(agentTopics).toContain('G-draft');
    expect(agentTopics).not.toContain('G-beta');
  });
});

describe('the list', () => {
  it('filters by time, brand, account, network, status, type, rubric and assignee, ordered by publish time', async () => {
    const brand = (await json(owner.post('/content/brands', { projectId: acme, name: `List ${ulid()}` }))).id;
    const x = (await json(owner.post(`/content/brands/${brand}/accounts`, { networkId: 'cnet_x', handle: '@l' }))).id;
    const li = (await json(owner.post(`/content/brands/${brand}/accounts`, { networkId: 'cnet_linkedin', handle: 'L' }))).id;
    const r = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'R' }))).id;
    const mk = (body: Record<string, unknown>) => json(owner.post('/content/items', { accountId: x, ...body }));
    const late = await mk({ topic: 'late', publishAt: '2026-12-10T10:00:00Z' });
    const early = await mk({ topic: 'early', publishAt: '2026-12-03T10:00:00Z', rubricId: r, assigneeId: users.member!.userId });
    const linked = await mk({ topic: 'linkedin', accountId: li, type: 'quote', publishAt: '2026-12-05T10:00:00Z' });
    const undated = await mk({ topic: 'undated', status: 'idea' });
    const out = async (q: string) => ((await json(owner.get(`/content/items?brandId=${brand}${q}`))).data as any[]).map((i) => i.topic);
    expect(await out('')).toEqual(['early', 'linkedin', 'late']);
    expect(await out('&undated=1')).toEqual(['early', 'linkedin', 'late', 'undated']);
    expect(await out('&from=2026-12-04T00:00:00Z&to=2026-12-10T10:00:00Z')).toEqual(['linkedin']);
    expect(await out(`&accountId=${li}`)).toEqual(['linkedin']);
    expect(await out('&networkId=cnet_x')).toEqual(['early', 'late']);
    expect(await out(`&rubricId=${r}`)).toEqual(['early']);
    expect(await out(`&assigneeId=${users.member!.userId}`)).toEqual(['early']);
    expect(await out('&type=quote,thread')).toEqual(['linkedin']);
    expect(await out('&status=idea&undated=1')).toEqual(['undated']);
    expect((await owner.get('/content/items?status=bogus')).status).toBe(400);
    const row = ((await json(owner.get(`/content/items?brandId=${brand}`))).data as any[])[0];
    expect(row).not.toHaveProperty('warnings');
    expect(row.parts).toEqual([]);
    expect([late, early, linked, undated].every((i) => i.id)).toBe(true);
  });
});

describe('the trail', () => {
  it('stays out of the audit log and the entity feed, and is served by the publication', async () => {
    const item = await readyDraft(owner, { topic: 'TRAIL_MARK_ITEM' });
    await json(owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'TRAIL_MARK_ITEM_2' }));
    const audit = await json(owner.get('/audit'));
    expect((audit.data as any[]).some((a) => a.entityType === 'content_item')).toBe(false);
    expect((await json(owner.get(`/audit/entity/content_item/${item.id}`))).data).toEqual([]);
    expect(JSON.stringify(await json(owner.get('/dashboard')))).not.toContain('TRAIL_MARK_ITEM');
    expect(JSON.stringify(await json(owner.get(`/content/items/${item.id}/activity`)))).toContain('TRAIL_MARK_ITEM_2');
  });

  it('streams content events only to non-guest readers of the project', async () => {
    const { eventAudience } = await import('../core/event-audience');
    const audience = await eventAudience({
      id: 'e', type: 'content.approved', aggregateType: 'content_item', aggregateId: 'i', payload: { projectId: acme }, occurredAt: '',
    });
    expect(audience).toEqual({ projectScope: [acme], permissionScope: ['projects.read'] });
  });
});

describe('the content module', () => {
  it('closes the publication routes when the workspace turns it off', async () => {
    expect((await owner.patch('/settings/workspace', { modules: { content: false } })).status).toBe(200);
    try {
      expect((await owner.get('/content/items')).status).toBe(404);
    } finally {
      await owner.patch('/settings/workspace', { modules: { content: true } });
    }
  });
});

describe('the database', () => {
  it('keeps each item\'s parts in order', async () => {
    const item = await readyDraft(owner, { type: 'thread', parts: [{ body: 'a' }, { body: 'b' }, { body: 'c' }] });
    const { db } = getDb();
    const rows = await db.select().from(schema.contentItemParts).where(and(eq(schema.contentItemParts.itemId, item.id)));
    expect(rows.sort((x, y) => x.position - y.position).map((r) => r.body)).toEqual(['a', 'b', 'c']);
  });
});
