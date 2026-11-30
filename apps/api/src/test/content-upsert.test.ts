/**
 * Content planning, unit U4 (plan 2026-11-30-001, R26): the upsert by
 * external key behind the upsert_content MCP tool, and the card's `textBy`.
 *
 * The upsert holds to upsert_task's contract: a re-run finds the brand's
 * publication by its key and never files a second one, a run that changes
 * nothing writes nothing, and a publication changed another way since the
 * last upsert – or one a person has in review or approved – is refused
 * without force. Each write stores the fingerprint of what it wrote
 * (content_items.upsert_fingerprint, migration 0065).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { getDb, schema, eq, and, isNull } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

type Req = ReturnType<typeof reqAs>;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Req;
let guest: Req;
let agent: Req;
let solovei: string;
let xAccount: string;
let linkedinAccount: string;
let rubric: string;

const PUBLISH_AT = '2026-12-01T09:00:00.000Z';

async function upsert(by: Req, body: Record<string, unknown>) {
  return by.post('/content/items/upsert', { accountId: xAccount, ...body });
}

async function itemsWithKey(key: string) {
  const { db } = getDb();
  return db.select().from(schema.contentItems)
    .where(and(eq(schema.contentItems.brandId, solovei), eq(schema.contentItems.externalKey, key), isNull(schema.contentItems.deletedAt)));
}

async function versionsOf(id: string): Promise<number> {
  const { db } = getDb();
  return (await db.select().from(schema.contentItemVersions).where(eq(schema.contentItemVersions.itemId, id))).length;
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  guest = reqAs(users.guest!.cookie);
  agent = reqAs(users.agent!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }));
  const acme = (await json(owner.post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  for (const key of ['guest', 'agent'] as const) {
    await json(owner.post(`/projects/${acme}/members`, { userId: users[key]!.userId, role: 'member', canWriteTasks: true }));
  }
  const { db } = getDb();
  await db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, users.agent!.userId));
  solovei = (await json(owner.post('/content/brands', { projectId: acme, name: 'Solovei', bannedSymbols: ['—'] }))).id;
  xAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@solovei' }))).id;
  linkedinAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_linkedin', handle: 'Solovei' }))).id;
  rubric = (await json(owner.post(`/content/brands/${solovei}/rubrics`, { name: 'Analytics', targetShare: 40 }))).id;
});

describe('upsert by external key', () => {
  it('creates once, then a re-run with the same fields writes nothing and files no twin', async () => {
    const body = {
      externalKey: 'dec-01-x', type: 'thread', publishAt: PUBLISH_AT, timezone: 'Europe/Kyiv', topic: 'Five lessons',
      rubricId: rubric, sources: ['https://solovei.ai/cases'], parts: [{ body: '1/ One' }, { body: '2/ Two — dash' }],
    };
    const first = await upsert(agent, body);
    expect(first.status).toBe(201);
    const created = await json(first);
    expect(created).toMatchObject({ action: 'created', itemId: expect.any(String) });
    expect(created.item).toMatchObject({ status: 'draft', externalKey: 'dec-01-x', type: 'thread', parts: body.parts });
    // The warnings come back as from create, and the write stands.
    expect(created.item.warnings).toEqual([expect.objectContaining({ kind: 'banned_symbol', part: 1 })]);
    const [row] = await itemsWithKey('dec-01-x');
    expect(row!.upsertFingerprint).toMatch(/^[0-9a-f]{64}$/);

    const again = await upsert(agent, body);
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ action: 'unchanged', itemId: created.itemId, changed: [], item: { version: created.item.version } });
    expect(await itemsWithKey('dec-01-x')).toHaveLength(1);
    expect(await versionsOf(created.itemId)).toBe(1);
  });

  it('updates the same publication when the agent\'s own content changed, and stores the new fingerprint', async () => {
    const created = await json(upsert(agent, { externalKey: 'dec-02-x', topic: 'Draft', parts: [{ body: 'v1' }] }));
    const res = await upsert(agent, { externalKey: 'dec-02-x', topic: 'Draft', parts: [{ body: 'v2' }], publishAt: PUBLISH_AT });
    expect(res.status).toBe(200);
    const out = await json(res);
    expect(out).toMatchObject({ action: 'updated', itemId: created.itemId, changed: ['publishAt', 'parts'] });
    expect(out.item).toMatchObject({ parts: [{ body: 'v2' }], publishAt: PUBLISH_AT, version: created.item.version + 1 });
    expect(await itemsWithKey('dec-02-x')).toHaveLength(1);
    // A third run of the same plan: nothing left to write.
    expect((await json(upsert(agent, { externalKey: 'dec-02-x', parts: [{ body: 'v2' }] }))).action).toBe('unchanged');
  });

  it('refuses to overwrite a person\'s edit without force, and replaces it with force', async () => {
    const created = await json(upsert(agent, { externalKey: 'dec-03-x', topic: 'Agent topic', parts: [{ body: 'agent text' }] }));
    const edit = await owner.patch(`/content/items/${created.itemId}`, { version: created.item.version, parts: [{ body: 'Roman\'s text' }] });
    expect(edit.status).toBe(200);

    const refused = await upsert(agent, { externalKey: 'dec-03-x', parts: [{ body: 'agent text, regenerated' }] });
    expect(refused.status).toBe(409);
    const body = await json(refused);
    expect(body.error.message).toMatch(/changed in ordi since it was last written by upsert/);
    expect(body.error.message).toMatch(/force/);
    const [kept] = await itemsWithKey('dec-03-x');
    expect((await json(owner.get(`/content/items/${kept!.id}`))).parts).toEqual([{ body: 'Roman\'s text' }]);

    // The edit left the field the run asks for as it is: nothing to write, nothing refused.
    expect((await json(upsert(agent, { externalKey: 'dec-03-x', parts: [{ body: 'Roman\'s text' }] }))).action).toBe('unchanged');

    const forced = await upsert(agent, { externalKey: 'dec-03-x', parts: [{ body: 'agent text, regenerated' }], force: true });
    expect(forced.status).toBe(200);
    expect((await json(forced)).item.parts).toEqual([{ body: 'agent text, regenerated' }]);
    // Written by upsert again: the next run sees its own content.
    expect((await upsert(agent, { externalKey: 'dec-03-x', parts: [{ body: 'v3' }] })).status).toBe(200);
  });

  it('takes a change outside the fields it writes for no edit: a blocker a person set does not stop the run', async () => {
    const created = await json(upsert(agent, { externalKey: 'dec-04-x', parts: [{ body: 'one' }] }));
    await json(owner.patch(`/content/items/${created.itemId}`, { version: created.item.version, blocker: 'Needs the chart' }));
    const res = await upsert(agent, { externalKey: 'dec-04-x', parts: [{ body: 'two' }] });
    expect(res.status).toBe(200);
    expect((await json(res)).item).toMatchObject({ parts: [{ body: 'two' }], blocker: 'Needs the chart' });
  });

  it('refuses a publication not written by upsert without force', async () => {
    const made = await json(owner.post('/content/items', { accountId: xAccount, externalKey: 'dec-05-x', parts: [{ body: 'by hand' }] }));
    const res = await upsert(agent, { externalKey: 'dec-05-x', parts: [{ body: 'generated' }] });
    expect(res.status).toBe(409);
    expect((await json(res)).error.message).toMatch(/was not written by upsert/);
    expect((await json(owner.get(`/content/items/${made.id}`))).parts).toEqual([{ body: 'by hand' }]);
  });

  it('leaves a publication in review or approved alone without force, and an approved one goes back to draft with it', async () => {
    const created = await json(upsert(agent, {
      externalKey: 'dec-06-x', rubricId: rubric, publishAt: PUBLISH_AT, parts: [{ body: 'Ready to go' }],
    }));
    const submitted = await json(agent.post(`/content/items/${created.itemId}/submit`, { version: created.item.version }));
    expect(submitted.status).toBe('in_review');
    const inReview = await upsert(agent, { externalKey: 'dec-06-x', parts: [{ body: 'Changed while in review' }] });
    expect(inReview.status).toBe(409);
    expect((await json(inReview)).error.message).toMatch(/is in review/);
    // The same plan run again changes nothing: no refusal for an item a person has.
    expect((await json(upsert(agent, { externalKey: 'dec-06-x', parts: [{ body: 'Ready to go' }] }))).action).toBe('unchanged');

    const ok = await owner.post(`/content/items/${created.itemId}/approve`, { version: submitted.version });
    expect(ok.status).toBe(200);
    const refused = await upsert(agent, { externalKey: 'dec-06-x', parts: [{ body: 'Rewritten after approval' }] });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.message).toMatch(/is approved/);
    const forced = await json(upsert(agent, { externalKey: 'dec-06-x', parts: [{ body: 'Rewritten after approval' }], force: true }));
    expect(forced.item).toMatchObject({ status: 'draft', snapshot: null });
  });

  it('changes the account within the brand, which the fingerprint covers', async () => {
    const created = await json(upsert(agent, { externalKey: 'dec-07', parts: [{ body: 'same' }] }));
    const moved = await json(upsert(agent, { externalKey: 'dec-07', accountId: linkedinAccount, parts: [{ body: 'same' }] }));
    expect(moved).toMatchObject({ action: 'updated', itemId: created.itemId, changed: ['accountId'] });
    expect(moved.item.account.id).toBe(linkedinAccount);
    expect(await itemsWithKey('dec-07')).toHaveLength(1);
  });

  it('says what it would do on a dry run, and writes nothing', async () => {
    const create = await json(upsert(agent, { externalKey: 'dec-08-x', parts: [{ body: 'x' }], dryRun: true }));
    expect(create).toEqual({ action: 'would_create', itemId: null, changed: ['accountId', 'parts'] });
    expect(await itemsWithKey('dec-08-x')).toHaveLength(0);

    const made = await json(upsert(agent, { externalKey: 'dec-08-x', parts: [{ body: 'x' }] }));
    const update = await json(upsert(agent, { externalKey: 'dec-08-x', parts: [{ body: 'y' }], dryRun: true }));
    expect(update).toEqual({ action: 'would_update', itemId: made.itemId, changed: ['parts'] });
    expect((await json(owner.get(`/content/items/${made.itemId}`))).parts).toEqual([{ body: 'x' }]);
    // The dry run refuses what the write would refuse.
    await json(owner.patch(`/content/items/${made.itemId}`, { version: made.item.version, topic: 'A person was here' }));
    expect((await upsert(agent, { externalKey: 'dec-08-x', topic: 'Agent', dryRun: true })).status).toBe(409);
  });

  it('refuses when the key names another publication than the one the call was decided for', async () => {
    const made = await json(upsert(agent, { externalKey: 'dec-09-x', parts: [{ body: 'x' }] }));
    const wrong = await upsert(owner, { externalKey: 'dec-09-x', parts: [{ body: 'y' }], expectItemId: '01JZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect(wrong.status).toBe(409);
    expect((await json(wrong)).error.message).toMatch(/names a different publication/);
    const none = await upsert(owner, { externalKey: 'dec-09-x', parts: [{ body: 'y' }], expectItemId: null });
    expect(none.status).toBe(409);
    const right = await upsert(owner, { externalKey: 'dec-09-x', parts: [{ body: 'y' }], expectItemId: made.itemId });
    expect(right.status).toBe(200);
  });

  it('refuses a guest of the project', async () => {
    const res = await upsert(guest, { externalKey: 'dec-10-x', parts: [{ body: 'x' }] });
    expect(res.status).toBe(403);
  });
});

describe('textBy on the card', () => {
  it('names who wrote the text as it stands, and whether that is the reader', async () => {
    const made = await json(agent.post('/content/items', { accountId: xAccount, parts: [{ body: 'by the agent' }] }));
    expect(made.textBy).toMatchObject({ id: users.agent!.userId, actorType: 'agent', you: true });
    const asOwner = await json(owner.get(`/content/items/${made.id}`));
    expect(asOwner.textBy).toMatchObject({ id: users.agent!.userId, you: false });

    const edited = await json(owner.patch(`/content/items/${made.id}`, { version: made.version, parts: [{ body: 'by Roman' }] }));
    expect(edited.textBy).toMatchObject({ id: users.owner!.userId, actorType: 'user', you: true });
    expect((await json(agent.get(`/content/items/${made.id}`))).textBy).toMatchObject({ id: users.owner!.userId, you: false });
    // A change to something else leaves the text's author as it was.
    const moved = await json(agent.patch(`/content/items/${made.id}`, { version: edited.version, topic: 'New topic' }));
    expect(moved.textBy).toMatchObject({ id: users.owner!.userId, you: false });
  });

  it('is not on the list rows, and a guest never gets it', async () => {
    const made = await json(owner.post('/content/items', {
      accountId: xAccount, rubricId: rubric, publishAt: PUBLISH_AT, parts: [{ body: 'for the client' }],
    }));
    await json(owner.post(`/content/items/${made.id}/submit`, { version: made.version }));
    expect(await json(guest.get(`/content/items/${made.id}`))).not.toHaveProperty('textBy');
    const rows = (await json(owner.get('/content/items?undated=1'))).data;
    expect(rows.find((r: { id: string }) => r.id === made.id)).not.toHaveProperty('textBy');
  });
});

void app;
