/**
 * Content planning, unit U1 (plan 2026-11-30-001): brands, networks,
 * accounts and rubrics.
 *
 * A brand answers to its project (KD3): someone who cannot open the project
 * does not learn the brand exists, and a guest of the project sees its name,
 * colour and accounts but never the card. An agent writes a brand, its
 * accounts and rubrics as a person with its project role does (KD8, revised
 * 2026-12-01), and its writes are logged as its own. A brand's trail
 * holds the card, so it stays out of every general feed.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { getDb, schema, eq, sql } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

/**
 * A hook run once, right after the actor's projects are read: what another
 * request changes between that read and the next one.
 */
const between = vi.hoisted(() => ({ next: null as null | (() => Promise<void>) }));
vi.mock('../core/access', async (importOriginal) => {
  const real = await importOriginal<typeof import('../core/access')>();
  return {
    ...real,
    accessibleProjectIds: async (...args: Parameters<typeof real.accessibleProjectIds>) => {
      const ids = await real.accessibleProjectIds(...args);
      const hook = between.next;
      between.next = null;
      if (hook) await hook();
      return ids;
    },
  };
});

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: ReturnType<typeof reqAs>;
let member: ReturnType<typeof reqAs>;
let guest: ReturnType<typeof reqAs>;
let agent: ReturnType<typeof reqAs>;
let acme: string;
let beta: string;
let solovei: { id: string; version: number };
let ordi: { id: string };
let network: string;

const CARD_SECRET = 'never mention the 2023 pivot';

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
  // The guest and the agent are on Acme only; the member runs Acme.
  for (const key of ['guest', 'agent'] as const) {
    await json(owner.post(`/projects/${acme}/members`, { userId: users[key]!.userId, role: 'member', canWriteTasks: true }));
  }
  await json(owner.post(`/projects/${acme}/members`, { userId: users.member!.userId, role: 'admin', canWriteTasks: true }));
  // The seed gives every role a person; a real agent is an agent user.
  const { db } = getDb();
  await db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, users.agent!.userId));

  const created = await owner.post('/content/brands', {
    projectId: acme, name: 'Solovei', color: '#1f6feb', language: 'uk',
    positioning: 'Call analytics for sales teams', neverMention: [CARD_SECRET],
    bannedSymbols: ['—'], facts: [{ text: '40 clients', confirmed: false }],
  });
  expect(created.status).toBe(201);
  solovei = await json(created);
  ordi = await json(owner.post('/content/brands', { projectId: beta, name: 'Ordi' }));
  network = (await json(owner.post('/content/networks', { kind: 'other', name: `Mastodon ${Date.now()}`, charLimit: 500 }))).id;
  await json(owner.post(`/content/brands/${solovei.id}/accounts`, { networkId: 'cnet_x', handle: '@solovei', url: 'https://x.com/solovei' }));
  await json(owner.post(`/content/brands/${solovei.id}/rubrics`, { name: 'Analytics', targetShare: 40 }));
  solovei = await json(owner.get(`/content/brands/${solovei.id}`));
});

describe('a brand and its card', () => {
  it('reads back the card, accounts and rubrics, with fact ids and deduplicated lists', async () => {
    const b = await json(owner.get(`/content/brands/${solovei.id}`));
    expect(b.project).toMatchObject({ id: acme, key: 'ACM' });
    expect(b.card).toMatchObject({ language: 'uk', positioning: 'Call analytics for sales teams', bannedSymbols: ['—'], neverMention: [CARD_SECRET] });
    expect(b.card.facts).toEqual([{ id: expect.any(String), text: '40 clients', sourceUrl: null, confirmed: false }]);
    expect(b.accounts).toEqual([expect.objectContaining({ handle: '@solovei', network: expect.objectContaining({ id: 'cnet_x', kind: 'x', charLimit: 280 }) })]);
    expect(b.rubrics).toEqual([expect.objectContaining({ name: 'Analytics', targetShare: 40, color: '#1f6feb' })]);
  });

  it('is created with its first accounts and rubrics together, or not at all', async () => {
    const res = await owner.post('/content/brands', {
      projectId: acme, name: 'Starter', color: '#0a7d4f',
      accounts: [{ networkId: 'cnet_telegram', handle: '@starter' }], rubrics: [{ name: 'General' }],
    });
    expect(res.status).toBe(201);
    const brand = await json(res);
    expect(brand.accounts).toEqual([expect.objectContaining({ handle: '@starter', kind: 'page', network: expect.objectContaining({ kind: 'telegram' }) })]);
    expect(brand.rubrics).toEqual([expect.objectContaining({ name: 'General', targetShare: null, color: '#0a7d4f' })]);
    const trail = (await json(owner.get(`/content/brands/${brand.id}/activity`))).data.map((a: { action: string }) => a.action);
    expect(trail.sort()).toEqual(['account_added', 'created', 'rubric_added']);

    const before = (await json(owner.get('/content/brands'))).data.length;
    const bad = await owner.post('/content/brands', { projectId: acme, name: 'Half made', accounts: [{ networkId: 'cnet_nope', handle: '@x' }] });
    expect(bad.status).toBe(404);
    // A write that fails after the brand and its account are in takes them back out.
    const { db } = getDb();
    await db.execute(sql`create function refuse_rubric() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`);
    await db.execute(sql`create trigger refuse_rubric before insert on content_rubrics for each row when (new.name = 'Refused') execute function refuse_rubric()`);
    try {
      const failed = await owner.post('/content/brands', {
        projectId: acme, name: 'Half made', accounts: [{ networkId: 'cnet_x', handle: '@half' }], rubrics: [{ name: 'Refused' }],
      });
      expect(failed.status).toBe(500);
    } finally {
      await db.execute(sql`drop trigger refuse_rubric on content_rubrics`);
      await db.execute(sql`drop function refuse_rubric()`);
    }
    expect((await json(owner.get('/content/brands'))).data).toHaveLength(before);
    expect(await db.select().from(schema.contentAccounts).where(eq(schema.contentAccounts.handle, '@half'))).toEqual([]);
    await owner.del(`/content/brands/${brand.id}`);
  });

  it('refuses a second brand of the same name in one project, whatever its case', async () => {
    const res = await owner.post('/content/brands', { projectId: acme, name: 'solovei' });
    expect(res.status).toBe(422);
    expect((await json(res)).error.code).toBe('domain_rule');
    const other = await json(owner.post('/content/brands', { projectId: acme, name: 'Other' }));
    const rename = await owner.patch(`/content/brands/${other.id}`, { name: 'SOLOVEI', version: 1 });
    expect(rename.status).toBe(422);
    await owner.del(`/content/brands/${other.id}`);
  });

  it('allows the same name in another project, so a name tells nothing about projects one cannot open', async () => {
    const twin = await owner.post('/content/brands', { projectId: beta, name: 'Solovei' });
    expect(twin.status).toBe(201);
    await owner.del(`/content/brands/${(await json(twin)).id}`);
  });

  it('refuses an edit made against a stale version', async () => {
    const first = await owner.patch(`/content/brands/${solovei.id}`, { tone: 'Calm, concrete', version: solovei.version });
    expect(first.status).toBe(200);
    const fresh = await json(first);
    expect(fresh.version).toBe(solovei.version + 1);
    const stale = await member.patch(`/content/brands/${solovei.id}`, { tone: 'Loud', version: solovei.version });
    expect(stale.status).toBe(409);
    expect((await json(owner.get(`/content/brands/${solovei.id}`))).card.tone).toBe('Calm, concrete');
    solovei = fresh;
  });

  it('keeps fact ids across an edit and gives new facts their own', async () => {
    const before = await json(owner.get(`/content/brands/${solovei.id}`));
    const kept = before.card.facts[0];
    const res = await owner.patch(`/content/brands/${solovei.id}`, {
      version: before.version,
      facts: [{ ...kept, confirmed: true, sourceUrl: 'https://solovei.ai/cases' }, { text: 'Founded in 2022' }],
    });
    expect(res.status).toBe(200);
    const facts = (await json(res)).card.facts;
    expect(facts[0]).toEqual({ id: kept.id, text: '40 clients', sourceUrl: 'https://solovei.ai/cases', confirmed: true });
    expect(facts[1]).toMatchObject({ id: expect.any(String), text: 'Founded in 2022', confirmed: false });
    expect(facts[1].id).not.toBe(kept.id);
  });
});

describe('who sees a brand', () => {
  it('lists to a guest only the brands of their projects, without the card or rubrics', async () => {
    const list = (await json(guest.get('/content/brands'))).data as any[];
    expect(list.map((b) => b.name)).toEqual(['Solovei']);
    expect(list[0]).not.toHaveProperty('card');
    expect(list[0]).not.toHaveProperty('rubrics');
    expect(list[0].accounts.map((a: any) => a.handle)).toEqual(['@solovei']);
    expect(JSON.stringify(list)).not.toContain(CARD_SECRET);
  });

  it('answers 404 for a brand in a project the guest is not on, and hides the card of one they are on', async () => {
    expect((await guest.get(`/content/brands/${ordi.id}`)).status).toBe(404);
    const own = await json(guest.get(`/content/brands/${solovei.id}`));
    expect(own.name).toBe('Solovei');
    expect(own).not.toHaveProperty('card');
    expect(own).not.toHaveProperty('rubrics');
    expect(own.access).toEqual({ edit: false, admin: false });
    expect((await json(owner.get(`/content/brands/${solovei.id}`))).access).toEqual({ edit: true, admin: true });
    // The agent is a member of Acme: it edits the brand, it does not run it.
    expect((await json(agent.get(`/content/brands/${solovei.id}`))).access).toEqual({ edit: true, admin: false });
  });

  it('gives a guest no brand trail', async () => {
    expect((await json(guest.get(`/content/brands/${solovei.id}/activity`))).data).toEqual([]);
    expect((await guest.get(`/content/brands/${ordi.id}/activity`)).status).toBe(404);
    const trail = (await json(owner.get(`/content/brands/${solovei.id}/activity`))).data as any[];
    expect(trail.map((a) => a.action)).toEqual(expect.arrayContaining(['created', 'updated', 'account_added', 'rubric_added']));
  });

  it('lets a guest change nothing', async () => {
    expect((await guest.patch(`/content/brands/${solovei.id}`, { tone: 'x', version: 1 })).status).toBe(403);
    expect((await guest.post(`/content/brands/${solovei.id}/rubrics`, { name: 'Guest rubric' })).status).toBe(403);
    expect((await guest.post('/content/brands', { projectId: acme, name: 'Guest brand' })).status).toBe(403);
    expect((await guest.post(`/content/brands/${solovei.id}/accounts`, { networkId: 'cnet_x', handle: '@guest' })).status).toBe(403);
    expect((await guest.del(`/content/brands/${solovei.id}`)).status).toBe(403);
  });

  it('never lists a brand by an earlier read: a project deleted while the list is read takes its brands along', async () => {
    const type = await json(owner.post('/project-types', { name: 'Short-lived', revenueSource: 'none' }));
    const gamma = (await json(owner.post('/projects', { name: 'Gamma', key: 'GAM', projectTypeId: type.id }))).id;
    const doomed = await json(owner.post('/content/brands', { projectId: gamma, name: 'Doomed' }));
    // The list once read the projects first and the brands after: a project
    // deleted in between left its brands listed.
    between.next = async () => {
      await getDb().db.update(schema.projects).set({ deletedAt: new Date() }).where(eq(schema.projects.id, gamma));
    };
    const list = (await json(owner.get('/content/brands'))).data as any[];
    between.next = null;
    const [project] = await getDb().db.select({ deletedAt: schema.projects.deletedAt }).from(schema.projects).where(eq(schema.projects.id, gamma));
    if (project!.deletedAt) expect(list.map((b) => b.id)).not.toContain(doomed.id);
    await getDb().db.update(schema.projects).set({ deletedAt: new Date() }).where(eq(schema.projects.id, gamma));
    expect(((await json(owner.get('/content/brands'))).data as any[]).map((b) => b.id)).not.toContain(doomed.id);
  });

  it('filters the list by project', async () => {
    const list = (await json(owner.get(`/content/brands?projectId=${beta}`))).data as any[];
    expect(list.map((b) => b.name)).toEqual(['Ordi']);
  });
});

describe('an agent', () => {
  it('reads the card of a brand in its project', async () => {
    const b = await json(agent.get(`/content/brands/${solovei.id}`));
    expect(b.card.neverMention).toEqual([CARD_SECRET]);
  });

  it('creates, edits and archives a brand, its accounts and rubrics like a member, each write logged as its own', async () => {
    const created = await agent.post('/content/brands', { projectId: acme, name: 'Agent brand', language: 'en', bannedSymbols: ['—'] });
    expect(created.status).toBe(201);
    const b = await json(created);
    const edited = await agent.patch(`/content/brands/${b.id}`, { bannedWords: ['AgentPass'], version: b.version });
    expect(edited.status).toBe(200);
    expect((await json(edited)).card.bannedWords).toEqual(['AgentPass']);
    const account = await agent.post(`/content/brands/${b.id}/accounts`, { networkId: 'cnet_x', handle: '@agent' });
    expect(account.status).toBe(201);
    const accountId = (await json(account)).id;
    expect((await json(agent.patch(`/content/accounts/${accountId}`, { handle: '@agent_one' }))).handle).toBe('@agent_one');
    const rubric = await agent.post(`/content/brands/${b.id}/rubrics`, { name: 'Cases', targetShare: 60 });
    expect(rubric.status).toBe(201);
    const rubricId = (await json(rubric)).id;
    expect((await json(agent.patch(`/content/rubrics/${rubricId}`, { targetShare: 100 }))).targetShare).toBe(100);
    expect((await json(agent.patch(`/content/accounts/${accountId}`, { archived: true }))).archived).toBe(true);
    const trail = (await json(owner.get(`/content/brands/${b.id}/activity`))).data as any[];
    expect(trail.map((a) => a.action).sort()).toEqual(['account_added', 'account_updated', 'account_updated', 'created', 'rubric_added', 'rubric_updated', 'updated']);
    for (const a of trail) expect(a).toMatchObject({ actorId: users.agent!.userId, actorType: 'agent' });
    // A member does not delete or move a brand: project admin does, agent or person.
    expect((await agent.del(`/content/brands/${b.id}`)).status).toBe(403);
    await owner.del(`/content/brands/${b.id}`);
  });

  it('deletes a brand where it is a project admin', async () => {
    const type = await json(owner.post('/project-types', { name: 'Agent runs', revenueSource: 'none' }));
    const own = (await json(owner.post('/projects', { name: 'Agent Own', key: 'AGO', projectTypeId: type.id }))).id;
    await json(owner.post(`/projects/${own}/members`, { userId: users.agent!.userId, role: 'admin', canWriteTasks: true }));
    const b = await json(agent.post('/content/brands', { projectId: own, name: 'Short-lived' }));
    expect((await agent.del(`/content/brands/${b.id}`)).status).toBe(200);
    expect((await owner.get(`/content/brands/${b.id}`)).status).toBe(404);
  });

  it('changes nothing in a project it is not on', async () => {
    const before = await json(owner.get(`/content/brands/${ordi.id}`));
    const writes = [
      agent.post('/content/brands', { projectId: beta, name: 'Off project' }),
      agent.patch(`/content/brands/${ordi.id}`, { tone: 'x', version: before.version }),
      agent.del(`/content/brands/${ordi.id}`),
      agent.post(`/content/brands/${ordi.id}/accounts`, { networkId: 'cnet_x', handle: '@nope' }),
      agent.post(`/content/brands/${ordi.id}/rubrics`, { name: 'Nope' }),
    ];
    for (const res of await Promise.all(writes)) expect([403, 404]).toContain(res.status);
    const after = await json(owner.get(`/content/brands/${ordi.id}`));
    expect(after.version).toBe(before.version);
    expect(after.accounts).toEqual(before.accounts);
  });
});

describe('networks', () => {
  it('lists the seeded networks with their limits', async () => {
    const list = (await json(member.get('/content/networks'))).data as any[];
    expect(list.find((n) => n.id === 'cnet_x')).toMatchObject({ kind: 'x', name: 'X', charLimit: 280 });
    expect(list.find((n) => n.id === 'cnet_linkedin')).toMatchObject({ charLimit: 3000 });
  });

  it('needs settings.manage to write', async () => {
    expect((await member.post('/content/networks', { kind: 'other', name: 'Bluesky' })).status).toBe(403);
    expect((await member.patch(`/content/networks/${network}`, { charLimit: 300 })).status).toBe(403);
    const res = await owner.patch(`/content/networks/${network}`, { charLimit: 300 });
    expect((await json(res)).charLimit).toBe(300);
  });

  it('takes no new accounts once archived, and keeps the ones it has', async () => {
    const account = await json(owner.post(`/content/brands/${solovei.id}/accounts`, { networkId: network, handle: '@solovei@mastodon.social', kind: 'personal' }));
    await json(owner.patch(`/content/networks/${network}`, { archived: true }));
    const res = await owner.post(`/content/brands/${solovei.id}/accounts`, { networkId: network, handle: '@another' });
    expect(res.status).toBe(422);
    expect((await json(res)).error.code).toBe('domain_rule');
    const moved = await owner.patch(`/content/accounts/${account.id}`, { networkId: network, handle: '@renamed' });
    expect(moved.status).toBe(200);
    expect((await json(owner.get('/content/networks'))).data.some((n: any) => n.id === network)).toBe(false);
    expect((await json(owner.get('/content/networks?archived=1'))).data.find((n: any) => n.id === network)).toMatchObject({ archived: true });
    const b = await json(owner.get(`/content/brands/${solovei.id}`));
    expect(b.accounts.map((a: any) => a.handle)).toContain('@renamed');
  });
});

describe('accounts and rubrics', () => {
  it('archives an account and a rubric instead of deleting them', async () => {
    const b = await json(member.get(`/content/brands/${solovei.id}`));
    const acc = await json(member.patch(`/content/accounts/${b.accounts[0].id}`, { archived: true }));
    expect(acc.archived).toBe(true);
    const rub = await json(member.patch(`/content/rubrics/${b.rubrics[0].id}`, { archived: true, targetShare: 35 }));
    expect(rub).toMatchObject({ archived: true, targetShare: 35 });
    const after = await json(member.get(`/content/brands/${solovei.id}`));
    expect(after.accounts.find((a: any) => a.id === acc.id).archived).toBe(true);
    expect(after.rubrics.find((r: any) => r.id === rub.id).archived).toBe(true);
  });

  it('answers 404 for an account or rubric of a brand the reader cannot see', async () => {
    const acc = await json(owner.post(`/content/brands/${ordi.id}/accounts`, { networkId: 'cnet_linkedin', handle: 'Ordi', kind: 'page' }));
    const rub = await json(owner.post(`/content/brands/${ordi.id}/rubrics`, { name: 'Product' }));
    expect((await guest.patch(`/content/accounts/${acc.id}`, { handle: 'x' })).status).toBe(404);
    expect((await guest.patch(`/content/rubrics/${rub.id}`, { name: 'x' })).status).toBe(404);
  });
});

describe('moving and deleting a brand', () => {
  it('needs admin on both projects to move a brand', async () => {
    let b = await json(member.get(`/content/brands/${solovei.id}`));
    // Admin on Acme, but only a workspace member on Beta.
    const refused = await member.patch(`/content/brands/${solovei.id}`, { projectId: beta, version: b.version });
    expect(refused.status).toBe(403);
    await json(owner.post(`/projects/${beta}/members`, { userId: users.member!.userId, role: 'admin', canWriteTasks: true }));
    b = await json(member.get(`/content/brands/${solovei.id}`));
    const moved = await member.patch(`/content/brands/${solovei.id}`, { projectId: beta, version: b.version });
    expect(moved.status).toBe(200);
    expect((await json(moved)).project.id).toBe(beta);
    // The guest was on Acme only: the brand left with its project.
    expect((await guest.get(`/content/brands/${solovei.id}`)).status).toBe(404);
  });

  it('needs project admin to delete a brand, and a deleted name is free again', async () => {
    const brand = await json(owner.post('/content/brands', { projectId: acme, name: 'Personal' }));
    // A guest is a member of Acme, but never changes its brands.
    expect((await guest.del(`/content/brands/${brand.id}`)).status).toBe(403);
    expect((await owner.del(`/content/brands/${brand.id}`)).status).toBe(200);
    expect((await owner.get(`/content/brands/${brand.id}`)).status).toBe(404);
    expect((await owner.post('/content/brands', { projectId: acme, name: 'personal' })).status).toBe(201);
  });
});

describe('the brand trail', () => {
  it('stays out of the audit log, the entity feed and the home feed, even for audit.read', async () => {
    const b = await json(owner.get(`/content/brands/${solovei.id}`));
    expect((await owner.patch(`/content/brands/${solovei.id}`, { version: b.version, neverMention: [CARD_SECRET, 'TRAIL_MARK'] })).status).toBe(200);
    const audit = await json(owner.get('/audit'));
    expect((audit.data as any[]).some((a) => a.entityType === 'content_brand')).toBe(false);
    expect(JSON.stringify(audit)).not.toContain('TRAIL_MARK');
    expect((await json(owner.get(`/audit/entity/content_brand/${solovei.id}`))).data).toEqual([]);
    expect(JSON.stringify(await json(owner.get('/dashboard')))).not.toContain('TRAIL_MARK');
    expect(JSON.stringify(await json(member.get('/dashboard')))).not.toContain('TRAIL_MARK');
    // The brand itself still answers for its trail.
    expect(JSON.stringify(await json(owner.get(`/content/brands/${solovei.id}/activity`)))).toContain('TRAIL_MARK');
  });
});

describe('the content module', () => {
  it('closes the content routes when the workspace turns it off', async () => {
    expect((await owner.patch('/settings/workspace', { modules: { content: false } })).status).toBe(200);
    try {
      expect((await owner.get('/content/brands')).status).toBe(404);
      expect((await owner.get('/content/networks')).status).toBe(404);
    } finally {
      await owner.patch('/settings/workspace', { modules: { content: true } });
    }
    expect((await owner.get('/content/brands')).status).toBe(200);
  });
});
