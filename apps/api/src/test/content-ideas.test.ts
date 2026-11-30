/**
 * Content planning, unit U5 (plan 2026-11-30-001, R15-R17): the idea bank
 * and the rubric balance.
 *
 * Ideas answer to their brand's project like publications do, but they are
 * working material: a guest of the project sees no idea and no balance,
 * and writes neither. Agents add, edit and take ideas. Making a publication
 * of an idea goes through the publication rules, links both ways and marks
 * the idea taken in one transaction. The balance counts a brand's published
 * and planned publications by publish_at in [from, to) and marks a rubric
 * drifting past the workspace's threshold.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { balanceRows } from '../domains/content/ideas';

type Req = ReturnType<typeof reqAs>;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Req;
let member: Req;
let guest: Req;
let agent: Req;
let acme: string;
let beta: string;
let gamma: string;
let solovei: string;
let ordi: string;
let secret: string;
let xAccount: string;
let linkedinAccount: string;
let ordiAccount: string;
let rubric: string;
let ordiRubric: string;

const PUBLISH_AT = '2026-12-01T09:00:00.000Z';

async function idea(by: Req, brandId: string, extra: Record<string, unknown> = {}) {
  const res = await by.post('/content/ideas', { brandId, topic: 'Calls that close', ...extra });
  expect(res.status).toBe(201);
  return json(res);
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
  gamma = (await json(owner.post('/projects', { name: 'Gamma', key: 'GAM', projectTypeId: type.id, visibility: 'private' }))).id;
  // The guest (a client) and the agent work on Acme; the member runs it. Beta
  // is open to the workspace; Gamma is private, the owner's alone.
  for (const key of ['guest', 'agent'] as const) {
    await json(owner.post(`/projects/${acme}/members`, { userId: users[key]!.userId, role: 'member', canWriteTasks: true }));
  }
  await json(owner.post(`/projects/${acme}/members`, { userId: users.member!.userId, role: 'admin', canWriteTasks: true }));
  const { db } = getDb();
  await db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, users.agent!.userId));

  solovei = (await json(owner.post('/content/brands', { projectId: acme, name: 'Solovei' }))).id;
  ordi = (await json(owner.post('/content/brands', { projectId: beta, name: 'Ordi' }))).id;
  secret = (await json(owner.post('/content/brands', { projectId: gamma, name: 'Secret' }))).id;
  xAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@solovei' }))).id;
  linkedinAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_linkedin', handle: 'Solovei' }))).id;
  ordiAccount = (await json(owner.post(`/content/brands/${ordi}/accounts`, { networkId: 'cnet_x', handle: '@ordi' }))).id;
  rubric = (await json(owner.post(`/content/brands/${solovei}/rubrics`, { name: 'Analytics', targetShare: 40 }))).id;
  ordiRubric = (await json(owner.post(`/content/brands/${ordi}/rubrics`, { name: 'Product' }))).id;
});

afterAll(async () => {
  await owner.patch('/settings/workspace', { contentRubricDriftPp: 10 });
});

describe('the idea bank', () => {
  it('adds an idea with its rubric, source, priority and who proposed it', async () => {
    const created = await idea(owner, solovei, {
      rubricId: rubric, description: 'Three calls, one pattern', sourceUrl: 'https://example.com/post', priority: 'high',
    });
    expect(created).toMatchObject({
      brand: { id: solovei, name: 'Solovei', projectId: acme },
      rubric: { id: rubric, name: 'Analytics' },
      topic: 'Calls that close', description: 'Three calls, one pattern', sourceUrl: 'https://example.com/post',
      priority: 'high', status: 'new', contentItem: null,
      proposedBy: { id: users.owner!.userId },
      access: { edit: true, delete: true },
    });
    expect((await json(owner.get(`/content/ideas/${created.id}`))).id).toBe(created.id);
  });

  it('takes ideas from an agent, proposed by itself, and lets it edit them', async () => {
    const created = await idea(agent, solovei, { topic: 'An agent\'s idea' });
    expect(created.proposedBy).toMatchObject({ id: users.agent!.userId, actorType: 'agent' });
    const res = await agent.patch(`/content/ideas/${created.id}`, { version: created.version, priority: 'low', rubricId: rubric });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ priority: 'low', rubric: { id: rubric } });
  });

  it('refuses a rubric of another brand, a bad link, and a proposer off the project', async () => {
    expect((await owner.post('/content/ideas', { brandId: solovei, topic: 'x', rubricId: ordiRubric })).status).toBe(422);
    expect((await owner.post('/content/ideas', { brandId: solovei, topic: 'x', sourceUrl: 'ftp://example.com' })).status).toBe(400);
    expect((await owner.post('/content/ideas', { brandId: solovei, topic: '  ' })).status).toBe(400);
    // The guest is not on Beta.
    expect((await owner.post('/content/ideas', { brandId: ordi, topic: 'x', proposedBy: users.guest!.userId })).status).toBe(422);
  });

  it('refuses an edit against a stale version, and a taken status set by hand', async () => {
    const created = await idea(owner, solovei);
    expect((await owner.patch(`/content/ideas/${created.id}`, { version: created.version, topic: 'A' })).status).toBe(200);
    expect((await member.patch(`/content/ideas/${created.id}`, { version: created.version, topic: 'B' })).status).toBe(409);
    expect((await json(owner.get(`/content/ideas/${created.id}`))).topic).toBe('A');
    expect((await owner.patch(`/content/ideas/${created.id}`, { version: created.version + 1, status: 'taken' })).status).toBe(400);
  });

  it('filters by brand, rubric, status, priority, proposer and text, high priority first', async () => {
    const brand = (await json(owner.post('/content/brands', { projectId: acme, name: 'Filters' }))).id;
    const r = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Cases' }))).id;
    const low = await idea(owner, brand, { topic: 'Low one', priority: 'low' });
    const high = await idea(agent, brand, { topic: 'High one about 100%_done', priority: 'high', rubricId: r });
    const dropped = await idea(owner, brand, { topic: 'Dropped one', description: 'Needle in the description' });
    await owner.patch(`/content/ideas/${dropped.id}`, { version: dropped.version, status: 'dropped' });
    const list = async (q: string) => (await json(owner.get(`/content/ideas?brandId=${brand}${q}`))).data.map((i: any) => i.id);
    expect(await list('')).toEqual([high.id, dropped.id, low.id]);
    expect(await list(`&rubricId=${r}`)).toEqual([high.id]);
    expect(await list('&status=new')).toEqual([high.id, low.id]);
    expect(await list('&status=dropped,taken')).toEqual([dropped.id]);
    expect(await list('&priority=low,medium')).toEqual([dropped.id, low.id]);
    expect(await list(`&proposedBy=${users.agent!.userId}`)).toEqual([high.id]);
    expect(await list('&q=needle')).toEqual([dropped.id]);
    // Wildcards in the text are letters.
    expect(await list(`&q=${encodeURIComponent('100%_')}`)).toEqual([high.id]);
    expect(await list(`&q=${encodeURIComponent('%')}`)).toEqual([high.id]);
  });

  it('lets the creator or a project admin delete an idea, and no one else', async () => {
    const byAgent = await idea(agent, solovei);
    const byOwner = await idea(owner, solovei);
    // The agent is a member of Acme, not its admin, and did not add this one.
    expect((await agent.del(`/content/ideas/${byOwner.id}?version=${byOwner.version}`)).status).toBe(403);
    expect((await agent.del(`/content/ideas/${byAgent.id}?version=${byAgent.version}`)).status).toBe(200);
    expect((await owner.get(`/content/ideas/${byAgent.id}`)).status).toBe(404);
    // The member is Acme's admin.
    expect((await member.del(`/content/ideas/${byOwner.id}?version=${byOwner.version}`)).status).toBe(200);
  });

  it('deletes an idea only at the version the caller read', async () => {
    const created = await idea(owner, solovei);
    expect((await owner.del(`/content/ideas/${created.id}`)).status).toBe(400);
    const edited = await json(owner.patch(`/content/ideas/${created.id}`, { version: created.version, priority: 'low' }));
    expect((await owner.del(`/content/ideas/${created.id}?version=${created.version}`)).status).toBe(409);
    expect((await owner.del(`/content/ideas/${created.id}?version=${edited.version}`)).status).toBe(200);
  });
});

describe('who sees ideas and the balance', () => {
  let acmeIdea: any;
  let betaIdea: any;
  let gammaIdea: any;

  beforeAll(async () => {
    acmeIdea = await idea(owner, solovei, { topic: 'Acme idea' });
    betaIdea = await idea(owner, ordi, { topic: 'Beta idea' });
    gammaIdea = await idea(owner, secret, { topic: 'Gamma idea' });
  });

  const from = '2026-12-01T00:00:00.000Z';
  const to = '2026-12-08T00:00:00.000Z';

  it('shows a guest of the project no idea and no balance, and takes no writes from them', async () => {
    expect((await json(guest.get('/content/ideas'))).data).toEqual([]);
    expect((await json(guest.get(`/content/ideas?brandId=${solovei}`))).data).toEqual([]);
    expect((await guest.get(`/content/ideas/${acmeIdea.id}`)).status).toBe(404);
    expect((await guest.patch(`/content/ideas/${acmeIdea.id}`, { version: acmeIdea.version, topic: 'x' })).status).toBe(404);
    expect((await guest.post(`/content/ideas/${acmeIdea.id}/to-content`, { version: acmeIdea.version, accountId: xAccount })).status).toBe(404);
    expect((await guest.del(`/content/ideas/${acmeIdea.id}?version=${acmeIdea.version}`)).status).toBe(404);
    expect((await guest.post('/content/ideas', { brandId: solovei, topic: 'From a client' })).status).toBe(403);
    expect((await guest.get(`/content/brands/${solovei}/rubric-balance?from=${from}&to=${to}`)).status).toBe(403);
  });

  it('lists only the ideas of projects the reader can open, and hides the others outright', async () => {
    const ids = (await json(member.get('/content/ideas'))).data.map((i: any) => i.id);
    expect(ids).toContain(acmeIdea.id);
    expect(ids).toContain(betaIdea.id);
    expect(ids).not.toContain(gammaIdea.id);
    expect((await member.get(`/content/ideas/${gammaIdea.id}`)).status).toBe(404);
    expect((await member.get(`/content/brands/${secret}/rubric-balance?from=${from}&to=${to}`)).status).toBe(404);
    expect((await json(owner.get('/content/ideas'))).data.map((i: any) => i.id)).toContain(gammaIdea.id);
  });

  it('lets a reader who is not a member read but not write', async () => {
    // The member reads Beta, a workspace project, without being on it.
    const read = await json(member.get(`/content/ideas/${betaIdea.id}`));
    expect(read.access).toEqual({ edit: false, delete: false });
    expect((await member.patch(`/content/ideas/${betaIdea.id}`, { version: betaIdea.version, topic: 'x' })).status).toBe(403);
    expect((await member.post('/content/ideas', { brandId: ordi, topic: 'x' })).status).toBe(403);
    expect((await member.post(`/content/ideas/${betaIdea.id}/to-content`, { version: betaIdea.version })).status).toBe(403);
    expect((await member.get(`/content/brands/${ordi}/rubric-balance?from=${from}&to=${to}`)).status).toBe(200);
  });

  it('gives an agent on the project the balance', async () => {
    expect((await agent.get(`/content/brands/${solovei}/rubric-balance?from=${from}&to=${to}`)).status).toBe(200);
  });
});

describe('making a publication of an idea', () => {
  it('writes a draft from the idea, links both ways and marks the idea taken', async () => {
    const source = await idea(agent, solovei, {
      topic: 'Five lessons from calls', description: 'Start with the third call.', sourceUrl: 'https://example.com/calls', rubricId: rubric,
    });
    const res = await agent.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: xAccount, publishAt: PUBLISH_AT });
    expect(res.status).toBe(201);
    const { idea: taken, item } = await json(res);
    expect(item).toMatchObject({
      status: 'draft', type: 'post', topic: 'Five lessons from calls', ideaId: source.id, publishAt: PUBLISH_AT,
      account: { id: xAccount }, rubric: { id: rubric }, sources: ['https://example.com/calls'],
      parts: [{ body: 'Start with the third call.' }],
    });
    expect(taken).toMatchObject({ status: 'taken', contentItem: { id: item.id, status: 'draft', topic: 'Five lessons from calls' } });
    expect(taken.version).toBe(source.version + 1);
    expect((await json(owner.get(`/content/items/${item.id}`))).ideaId).toBe(source.id);
    // The publication is a publication like any other: its text has a first version.
    expect((await json(owner.get(`/content/items/${item.id}/versions`))).data).toHaveLength(1);
  });

  it('starts it as an idea when asked, with no text when the idea has no description', async () => {
    const source = await idea(owner, solovei, { topic: 'Bare' });
    const { item } = await json(owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: linkedinAccount, status: 'idea' }));
    expect(item).toMatchObject({ status: 'idea', parts: [], publishAt: null, rubric: null });
  });

  it('picks the brand\'s only account, and asks which one when there are several', async () => {
    const single = await idea(owner, ordi);
    const { item } = await json(owner.post(`/content/ideas/${single.id}/to-content`, { version: single.version }));
    expect(item.account.id).toBe(ordiAccount);
    const several = await idea(owner, solovei);
    const res = await owner.post(`/content/ideas/${several.id}/to-content`, { version: several.version });
    expect(res.status).toBe(422);
    expect((await json(res)).error.details.accounts.map((a: any) => a.id).sort()).toEqual([xAccount, linkedinAccount].sort());
    expect((await json(owner.get(`/content/ideas/${several.id}`))).status).toBe('new');
  });

  it('refuses a second publication, a stale version, a dropped idea and an account of another brand', async () => {
    const source = await idea(owner, solovei);
    expect((await owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: ordiAccount })).status).toBe(422);
    expect((await owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version + 1, accountId: xAccount })).status).toBe(409);
    const first = await owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: xAccount });
    expect(first.status).toBe(201);
    const after = (await json(first)).idea;
    const again = await owner.post(`/content/ideas/${source.id}/to-content`, { version: after.version, accountId: xAccount });
    expect(again.status).toBe(422);
    expect((await json(again)).error.details.contentItemId).toBe(after.contentItem.id);
    const items = (await json(owner.get(`/content/items?brandId=${solovei}&undated=1`))).data.filter((i: any) => i.ideaId === source.id);
    expect(items).toHaveLength(1);

    const dropped = await idea(owner, solovei);
    const d = await json(owner.patch(`/content/ideas/${dropped.id}`, { version: dropped.version, status: 'dropped' }));
    expect((await owner.post(`/content/ideas/${dropped.id}/to-content`, { version: d.version, accountId: xAccount })).status).toBe(422);
  });

  it('holds every publication rule, and leaves the idea new when one refuses', async () => {
    const brand = (await json(owner.post('/content/brands', { projectId: acme, name: 'Rules' }))).id;
    const account = (await json(owner.post(`/content/brands/${brand}/accounts`, { networkId: 'cnet_x', handle: '@rules' }))).id;
    const old = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Old' }))).id;
    const source = await idea(owner, brand, { rubricId: old });
    await owner.patch(`/content/rubrics/${old}`, { archived: true });
    const res = await owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: account });
    expect(res.status).toBe(422);
    expect((await json(res)).error.message).toMatch(/archived/);
    expect((await json(owner.get(`/content/ideas/${source.id}`))).status).toBe('new');
    expect((await json(owner.get(`/content/items?brandId=${brand}&undated=1`))).data).toEqual([]);
  });

  it('keeps a taken idea taken while its publication lives, and puts it back when the publication is deleted', async () => {
    const source = await idea(owner, solovei);
    const { idea: taken, item } = await json(owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: xAccount }));
    const refused = await owner.patch(`/content/ideas/${taken.id}`, { version: taken.version, status: 'dropped' });
    expect(refused.status).toBe(422);
    expect((await owner.del(`/content/items/${item.id}?version=${item.version}`)).status).toBe(200);
    const back = await json(owner.get(`/content/ideas/${taken.id}`));
    expect(back).toMatchObject({ status: 'new', contentItem: null });
  });

  it('takes an idea link on a publication only to an idea of the same brand', async () => {
    const other = await idea(owner, ordi);
    expect((await owner.post('/content/items', { accountId: xAccount, ideaId: other.id })).status).toBe(422);
    expect((await owner.post('/content/items', { accountId: xAccount, ideaId: '01JNOIDEA00000000000000000' })).status).toBe(422);
    const own = await idea(owner, solovei);
    const item = await json(owner.post('/content/items', { accountId: xAccount, ideaId: own.id }));
    expect(item.ideaId).toBe(own.id);
    expect((await owner.patch(`/content/items/${item.id}`, { version: item.version, ideaId: other.id })).status).toBe(422);
  });

  it('keeps the link of a publication made from an idea: the item side cannot change or clear it', async () => {
    const source = await idea(owner, solovei);
    const another = await idea(owner, solovei);
    const { item } = await json(owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: xAccount }));
    for (const ideaId of [another.id, null]) {
      const res = await owner.patch(`/content/items/${item.id}`, { version: item.version, ideaId });
      expect(res.status, String(ideaId)).toBe(422);
      expect((await json(res)).error.details.field).toBe('ideaId');
    }
    expect((await json(owner.get(`/content/items/${item.id}`))).ideaId).toBe(source.id);
    expect(await json(owner.get(`/content/ideas/${source.id}`))).toMatchObject({ status: 'taken', contentItem: { id: item.id } });
    // Other fields still change.
    expect((await owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'Retitled' })).status).toBe(200);
  });

  it('hides the idea link from a guest of the project, as it hides the rubric', async () => {
    const source = await idea(owner, solovei, { description: 'Text for review', rubricId: rubric });
    const { item } = await json(owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: xAccount, publishAt: PUBLISH_AT }));
    expect((await json(owner.get(`/content/items/${item.id}`))).ideaId).toBe(source.id);
    // A guest sees a publication from review on.
    expect((await owner.post(`/content/items/${item.id}/submit`, { version: item.version })).status).toBe(200);
    const listed = (await json(guest.get(`/content/items?brandId=${solovei}&undated=1&from=2026-11-01T00:00:00.000Z&to=2027-01-01T00:00:00.000Z`))).data;
    expect(listed.some((i: any) => i.id === item.id)).toBe(true);
    for (const i of listed) expect(i).not.toHaveProperty('ideaId');
    const seen = await guest.get(`/content/items/${item.id}`);
    expect(seen.status).toBe(200);
    const view = await json(seen);
    expect(view).not.toHaveProperty('ideaId');
    expect(view).not.toHaveProperty('rubric');
  });

  it('leaves the idea behind when a publication is copied to another brand', async () => {
    const source = await idea(owner, solovei);
    const { item } = await json(owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: xAccount }));
    const same = await json(owner.post(`/content/items/${item.id}/duplicate`, { accountId: linkedinAccount }));
    expect(same.ideaId).toBe(source.id);
    const other = await json(owner.post(`/content/items/${item.id}/duplicate`, { accountId: ordiAccount }));
    expect(other.ideaId).toBeNull();
  });

  it('copies no link to an idea that was deleted since', async () => {
    const source = await idea(owner, solovei);
    const { idea: taken, item } = await json(owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: xAccount }));
    expect((await owner.del(`/content/ideas/${taken.id}?version=${taken.version}`)).status).toBe(200);
    const copy = await owner.post(`/content/items/${item.id}/duplicate`, { accountId: linkedinAccount });
    expect(copy.status).toBe(201);
    expect((await json(copy)).ideaId).toBeNull();
  });
});

describe('the rubric balance', () => {
  let brand: string;
  let account: string;
  let a: string;
  let b: string;
  let c: string;
  let d: string;
  const FROM = '2026-12-01T00:00:00.000Z';
  const TO = '2026-12-08T00:00:00.000Z';
  const at = (day: number, hour = 9) => new Date(Date.UTC(2026, 11, day, hour)).toISOString();

  async function draft(rubricId: string | null, publishAt: string | null, status: 'idea' | 'draft' = 'draft') {
    return json(owner.post('/content/items', {
      accountId: account, status, rubricId, publishAt, topic: 'Counted', parts: [{ body: 'Text' }],
    }));
  }
  async function submitted(rubricId: string, publishAt: string) {
    const it = await draft(rubricId, publishAt);
    return json(owner.post(`/content/items/${it.id}/submit`, { version: it.version }));
  }
  async function approvedItem(rubricId: string, publishAt: string) {
    const it = await submitted(rubricId, publishAt);
    return json(owner.post(`/content/items/${it.id}/approve`, { version: it.version }));
  }
  const balance = async (from = FROM, to = TO) => {
    const res = await owner.get(`/content/brands/${brand}/rubric-balance?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    expect(res.status).toBe(200);
    return json(res);
  };
  const row = (bal: any, id: string) => bal.rubrics.find((r: any) => r.id === id);

  beforeAll(async () => {
    brand = (await json(owner.post('/content/brands', { projectId: acme, name: 'Balance' }))).id;
    account = (await json(owner.post(`/content/brands/${brand}/accounts`, { networkId: 'cnet_x', handle: '@balance' }))).id;
    a = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Analytics', targetShare: 35 }))).id;
    b = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Behind the scenes', targetShare: 30 }))).id;
    c = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Cases' }))).id;
    d = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Dropped rubric', targetShare: 20 }))).id;

    // Analytics: five counted – a draft at the window's very start, one in
    // review, one approved, one published, one paused from review.
    await draft(a, FROM);
    await submitted(a, at(2));
    await approvedItem(a, at(3));
    const toPublish = await approvedItem(a, at(4));
    await owner.post(`/content/items/${toPublish.id}/published`, { url: 'https://x.com/balance/status/1', snapshotHash: toPublish.snapshotHash });
    const toPause = await submitted(a, at(5));
    await owner.post(`/content/items/${toPause.id}/pause`, { version: toPause.version });
    // …and none of these: an idea, one paused from an idea, a deleted draft,
    // one at the window's end, one before it, one with no time.
    await draft(a, at(2), 'idea');
    const pausedIdea = await draft(a, at(2), 'idea');
    await owner.post(`/content/items/${pausedIdea.id}/pause`, { version: pausedIdea.version });
    const deleted = await draft(a, at(2));
    await owner.del(`/content/items/${deleted.id}`);
    await draft(a, TO);
    await draft(a, '2026-11-30T23:59:59.000Z');
    await draft(a, null);
    // Behind the scenes: two. Cases (no target): one. One without a rubric,
    // and one in a rubric archived since.
    await draft(b, at(6));
    await submitted(b, at(7, 23));
    await draft(c, at(3));
    await draft(null, at(4));
    await draft(d, at(5));
    await owner.patch(`/content/rubrics/${d}`, { archived: true });
    // Ideas in the bank are not publications.
    await idea(owner, brand, { rubricId: b, topic: 'Not counted' });
  });

  it('counts published and planned publications by publish time, and each live rubric\'s share and drift', async () => {
    const bal = await balance();
    expect(bal).toMatchObject({
      brand: { id: brand, name: 'Balance' }, from: FROM, to: TO, threshold: 10, total: 10, targetSum: 65,
      statuses: ['draft', 'in_review', 'approved', 'published'],
      archivedRubrics: { count: 1, share: 10 },
      withoutRubric: { count: 1, share: 10, items: [expect.objectContaining({ status: 'draft', publishAt: at(4), account: '@balance' })] },
    });
    expect(bal.rubrics.map((r: any) => r.id)).toEqual([a, b, c]);
    expect(row(bal, a)).toMatchObject({ targetShare: 35, count: 5, share: 50, drift: 15, drifting: true });
    // Exactly the threshold away is not drifting.
    expect(row(bal, b)).toMatchObject({ targetShare: 30, count: 2, share: 20, drift: -10, drifting: false });
    expect(row(bal, c)).toMatchObject({ targetShare: null, count: 1, share: 10, drift: null, drifting: false });
  });

  it('reads the threshold from the workspace setting', async () => {
    expect((await owner.patch('/settings/workspace', { contentRubricDriftPp: 9 })).status).toBe(200);
    expect((await json(owner.get('/settings/workspace'))).contentRubricDriftPp).toBe(9);
    const bal = await balance();
    expect(bal.threshold).toBe(9);
    expect(row(bal, b)).toMatchObject({ drift: -10, drifting: true });
    expect((await owner.patch('/settings/workspace', { contentRubricDriftPp: 0 })).status).toBe(400);
    expect((await member.patch('/settings/workspace', { contentRubricDriftPp: 20 })).status).toBe(403);
    await owner.patch('/settings/workspace', { contentRubricDriftPp: 10 });
  });

  it('moves with the window: the end is exclusive, the start inclusive', async () => {
    // The day before the window only: the one at 23:59:59 on 30 November.
    const before = await balance('2026-11-30T00:00:00.000Z', FROM);
    expect(before.total).toBe(1);
    expect(row(before, a)).toMatchObject({ count: 1, share: 100, drift: 65, drifting: true });
    // From the window's end on: the one at exactly TO.
    const after = await balance(TO, '2026-12-09T00:00:00.000Z');
    expect(after.total).toBe(1);
    // A window with an offset reads the same instants.
    const shifted = await balance('2026-12-01T02:00:00+02:00', '2026-12-08T02:00:00+02:00');
    expect(shifted.total).toBe(10);
  });

  it('shows an empty window as nothing counted, and drifting nowhere', async () => {
    const bal = await balance('2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z');
    expect(bal.total).toBe(0);
    expect(bal.rubrics.every((r: any) => r.count === 0 && r.share === null && r.drift === null && !r.drifting)).toBe(true);
    expect(bal.withoutRubric).toMatchObject({ count: 0, share: null, items: [] });
  });

  it('counts a publication made from an idea', async () => {
    const source = await idea(owner, brand, { rubricId: c, topic: 'Becomes a case' });
    await owner.post(`/content/ideas/${source.id}/to-content`, { version: source.version, accountId: account, publishAt: at(6) });
    const bal = await balance();
    expect(bal.total).toBe(11);
    expect(row(bal, c).count).toBe(2);
  });

  it('compares with the threshold in whole numbers: exactly the threshold away is not drifting', () => {
    // 7 of 25 is 28%; against an 18% target that is 10 points, which in
    // floating point comes out as 10.000000000000004.
    const [r] = balanceRows([{ id: 'r', name: 'R', color: '#000', targetShare: 18 }], new Map([['r', 7]]), 25, 10);
    expect(r).toMatchObject({ count: 7, share: 28, drift: 10, drifting: false });
    const [over] = balanceRows([{ id: 'r', name: 'R', color: '#000', targetShare: 17 }], new Map([['r', 7]]), 25, 10);
    expect(over).toMatchObject({ drift: 11, drifting: true });
    // Rounded to one decimal the same way above and below the target.
    const [up] = balanceRows([{ id: 'r', name: 'R', color: '#000', targetShare: 0 }], new Map([['r', 1]]), 8, 10);
    const [down] = balanceRows([{ id: 'r', name: 'R', color: '#000', targetShare: 25 }], new Map([['r', 1]]), 8, 10);
    expect(up!.drift).toBe(12.5);
    expect(down!.drift).toBe(-12.5);
    expect(balanceRows([{ id: 'r', name: 'R', color: '#000', targetShare: 25 }], new Map([['r', 1]]), 3, 10)[0]!.drift).toBe(8.3);
    expect(balanceRows([{ id: 'r', name: 'R', color: '#000', targetShare: 40 }], new Map([['r', 1]]), 3, 10)[0]!.drift).toBe(-6.7);
  });

  it('refuses a window that ends before it starts, or runs past 400 days', async () => {
    expect((await owner.get(`/content/brands/${brand}/rubric-balance?from=${encodeURIComponent(TO)}&to=${encodeURIComponent(FROM)}`)).status).toBe(400);
    expect((await owner.get(`/content/brands/${brand}/rubric-balance?from=${encodeURIComponent(FROM)}&to=2028-12-01T00:00:00.000Z`)).status).toBe(400);
    expect((await owner.get(`/content/brands/${brand}/rubric-balance`)).status).toBe(400);
  });
});

describe('the trail', () => {
  it('keeps an idea\'s trail out of the audit log, the entity feed and the dashboard', async () => {
    const created = await idea(owner, solovei, { topic: 'TRAIL_MARK_IDEA' });
    await json(owner.patch(`/content/ideas/${created.id}`, { version: created.version, priority: 'low' }));
    const audit = await json(owner.get('/audit'));
    expect((audit.data as any[]).some((a) => a.entityType === 'content_idea')).toBe(false);
    expect((await json(owner.get(`/audit/entity/content_idea/${created.id}`))).data).toEqual([]);
    const { db } = getDb();
    const rows = await db.select().from(schema.activityLog).where(eq(schema.activityLog.entityId, created.id));
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['created', 'updated']));
    // The trail names fields, never the idea's words.
    expect(JSON.stringify(rows)).not.toContain('TRAIL_MARK_IDEA');
  });
});

describe('the app routes', () => {
  it('serves the routes under /api/v1', async () => {
    const res = await app.request('/api/v1/content/ideas', { headers: { cookie: users.owner!.cookie } });
    expect(res.status).toBe(200);
  });
});
