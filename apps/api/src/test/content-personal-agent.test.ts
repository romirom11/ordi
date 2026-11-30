/**
 * The owner's own agent runs the content plan (content plan KD6 and KD8,
 * revised 2026-12-01): connected from Profile → Connections with a token of
 * its own, a personal agent reaches its owner's projects as a member at most,
 * and there it sets up a brand with its accounts and rubrics, writes and
 * approves a publication when told to, and links it to a CRM lead, which
 * takes crm.read and crm.write (PERSONAL_AGENT_PERMISSIONS ∩ the owner's).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { getDb, schema, eq, and } from '@ordi/db';
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { LEGACY_PERSONAL_AGENT_SCOPES } from '@ordi/shared';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

type Req = ReturnType<typeof reqAs>;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Req;
let acme: string;
let agentUserId: string;
let agentToken: string;

function bearer(token: string): Req {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const call = (method: string) => (path: string, body?: unknown) =>
    app.request(`/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { get: (p: string) => call('GET')(p), post: call('POST'), patch: call('PATCH'), put: call('PUT'), del: (p: string) => call('DELETE')(p) } as unknown as Req;
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Marketing', revenueSource: 'none' }));
  acme = (await json(owner.post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  expect((await owner.post('/my-agent', { name: 'Lead' })).status).toBe(201);
  const minted = await json(owner.post('/my-agent/tokens', { client: 'Claude Code', expiresInDays: 30 }));
  agentToken = minted.token;
  agentUserId = (await json(owner.get('/my-agent'))).agent.id;
});

describe('a personal agent in the content plan', () => {
  let brand: string;
  let account: string;
  let rubric: string;

  it('creates a brand in its owner\'s project, with accounts and rubrics, logged as itself', async () => {
    const agent = bearer(agentToken);
    const created = await agent.post('/content/brands', { projectId: acme, name: 'Solovei', language: 'en', bannedSymbols: ['—'] });
    expect(created.status).toBe(201);
    const b = await json(created);
    brand = b.id;
    expect(b.access).toEqual({ edit: true, admin: false });
    const acc = await agent.post(`/content/brands/${brand}/accounts`, { networkId: 'cnet_x', handle: '@solovei' });
    expect(acc.status).toBe(201);
    account = (await json(acc)).id;
    const rub = await agent.post(`/content/brands/${brand}/rubrics`, { name: 'Cases', targetShare: 100 });
    expect(rub.status).toBe(201);
    rubric = (await json(rub)).id;
    expect((await agent.patch(`/content/rubrics/${rubric}`, { targetShare: 60 })).status).toBe(200);
    const edited = await agent.patch(`/content/brands/${brand}`, { version: b.version, tone: 'Calm, concrete' });
    expect(edited.status).toBe(200);
    const trail = (await json(owner.get(`/content/brands/${brand}/activity`))).data as any[];
    expect(trail.map((a) => a.action)).toEqual(expect.arrayContaining(['created', 'account_added', 'rubric_added', 'rubric_updated', 'updated']));
    for (const a of trail) expect(a).toMatchObject({ actorId: agentUserId, actorType: 'agent' });
  });

  it('writes a publication, approves it when told to, and is held to the approved hash', async () => {
    const agent = bearer(agentToken);
    const draft = await json(agent.post('/content/items', {
      accountId: account, rubricId: rubric, type: 'comment', targetUrl: 'https://x.com/prospect/status/1',
      publishAt: '2026-12-03T09:00:00.000Z', topic: 'Reply', parts: [{ body: 'Thanks, here is how we do it.' }],
    }));
    const inReview = await json(agent.post(`/content/items/${draft.id}/submit`, { version: draft.version }));
    const approved = await agent.post(`/content/items/${draft.id}/approve`, { version: inReview.version });
    expect(approved.status).toBe(200);
    const item = await json(approved);
    expect(item).toMatchObject({ status: 'approved', approvedBy: { id: agentUserId } });
    expect((await agent.post(`/content/items/${draft.id}/published`, { url: 'https://x.com/solovei/status/2', snapshotHash: '0'.repeat(64) })).status).toBe(409);

    // A comment links to the lead it answers: the CRM is the agent's now too.
    const company = await agent.post('/companies', { name: 'Prospect Co' });
    expect(company.status).toBe(201);
    const lead = await agent.post('/leads', { companyId: (await json(company)).id, title: 'Prospect Co: call analytics' });
    expect(lead.status).toBe(201);
    const leadId = (await json(lead)).id;
    const linked = await agent.post(`/content/items/${draft.id}/crm-link`, { leadId, version: item.version });
    expect(linked.status).toBe(201);
    expect((await agent.get(`/sales-touches?leadId=${leadId}`)).status).toBe(200);
    expect((await agent.post(`/leads/${leadId}/replies`, { channel: 'x', text: 'Interesting, tell me more' })).status).toBe(201);
  });

  it('stays a member at most: deleting a brand takes project admin', async () => {
    expect((await bearer(agentToken).del(`/content/brands/${brand}`)).status).toBe(403);
    expect((await owner.get(`/content/brands/${brand}`)).status).toBe(200);
  });

  it('reaches the CRM with a token minted before crm joined its permissions', async () => {
    const raw = `ordi_${ulid()}`;
    await getDb().db.insert(schema.apiTokens).values({
      id: ulid(), userId: agentUserId, name: 'Older client', hash: createHash('sha256').update(raw).digest('hex'), prefix: raw.slice(0, 12),
      scopes: [...LEGACY_PERSONAL_AGENT_SCOPES], readOnly: false,
    });
    expect((await bearer(raw).get('/sales-touches?leadId=' + ulid())).status).not.toBe(403);
    // A narrower token stays narrow.
    const narrow = `ordi_${ulid()}`;
    await getDb().db.insert(schema.apiTokens).values({
      id: ulid(), userId: agentUserId, name: 'Read only CRM-less', hash: createHash('sha256').update(narrow).digest('hex'), prefix: narrow.slice(0, 12),
      scopes: ['projects.read'], readOnly: false,
    });
    expect((await bearer(narrow).get('/sales-touches?leadId=' + ulid())).status).toBe(403);
  });

  it('never holds more than its owner: a member\'s agent reads the CRM but does not write it', async () => {
    const member = reqAs(users.member!.cookie);
    expect((await member.post('/my-agent', { name: 'Robin' })).status).toBe(201);
    const minted = await json(member.post('/my-agent/tokens', { client: 'Cursor', expiresInDays: 30 }));
    const theirs = bearer(minted.token);
    expect((await theirs.post('/companies', { name: 'Nope Ltd' })).status).toBe(403);
    const [row] = await getDb().db.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.name, 'Robin'), eq(schema.users.actorType, 'agent')));
    expect(row).toBeTruthy();
  });
});
