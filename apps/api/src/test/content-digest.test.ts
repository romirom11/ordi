/**
 * Content planning, unit U8 (plan 2026-11-30-001, R23): the digest of
 * tomorrow's publications.
 *
 * At the workspace's digest hour, in the workspace's time zone, each person
 * who can approve in a brand's project gets that brand's publications of
 * tomorrow, and each person assigned one gets theirs; agents, guests and
 * people with nothing tomorrow get nothing. One digest per person per day,
 * however often the job runs; anything not approved is flagged; the bell
 * hides it from someone who has since lost one of its projects, or become a
 * guest.
 *
 * The workspace here is in New York, so the local days differ from the UTC
 * ones: 2026-12-01 17:05 in New York is 22:05 UTC, and "tomorrow"
 * (2026-12-02) runs from 05:00 UTC that day to 05:00 UTC the next.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getDb, schema, eq, and, inArray } from '@ordi/db';
import type { ContentDigestPayload } from '@ordi/shared';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { processOutboxOnce } from '../workers/relay';
import { runContentDigests, tomorrowWindow } from '../domains/content/digest';
import { notificationPath } from '../workers/consumers';

type Req = ReturnType<typeof reqAs>;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Req;
let acme: string;
let gamma: string;
let solovei: string;
let secret: string;
let xAccount: string;
let secretAccount: string;
let rubric: string;
let secretRubric: string;
const items: Record<string, string> = {};

const NY = 'America/New_York';
/** 2026-12-01, 17:05 in New York. */
const AT_HOUR = new Date('2026-12-01T22:05:00Z');

const as = (key: string): Req => reqAs(users[key]!.cookie);
const id = (key: string): string => users[key]!.userId;

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) if ((await processOutboxOnce(100)) === 0) return;
}

async function create(body: Record<string, unknown>) {
  const res = await owner.post('/content/items', { accountId: xAccount, rubricId: rubric, parts: [{ body: 'Calls, analysed.' }], ...body });
  expect(res.status).toBe(201);
  return json(res);
}

async function submit(item: { id: string; version: number }) {
  const res = await owner.post(`/content/items/${item.id}/submit`, { version: item.version });
  expect(res.status).toBe(200);
  return json(res);
}

async function digests(): Promise<Array<{ userId: string; payload: ContentDigestPayload }>> {
  const rows = await getDb().db.select().from(schema.notifications).where(eq(schema.notifications.type, 'content.digest'));
  return rows.map((r) => ({ userId: r.userId, payload: r.payload as ContentDigestPayload }));
}

const itemIds = (p: ContentDigestPayload) => p.brands.flatMap((b) => b.items.map((i) => i.id)).sort();

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = as('owner');
  const { db } = getDb();
  await db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, id('agent')));
  expect((await owner.patch('/settings/workspace', { timezone: NY, contentDigestHour: 17 })).status).toBe(200);

  const type = await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }));
  acme = (await json(owner.post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  gamma = (await json(owner.post('/projects', { name: 'Gamma', key: 'GAM', projectTypeId: type.id, visibility: 'private' }))).id;
  // Acme is open to the workspace: whoever holds projects.write runs it, and
  // the member runs it as its admin. The guest and the agent work on it.
  // Gamma is private: the owner's, and the member's as a member.
  await json(owner.post(`/projects/${acme}/members`, { userId: id('member'), role: 'admin', canWriteTasks: true }));
  for (const key of ['guest', 'agent'] as const) {
    await json(owner.post(`/projects/${acme}/members`, { userId: id(key), role: 'member', canWriteTasks: true }));
  }
  await json(owner.post(`/projects/${gamma}/members`, { userId: id('member'), role: 'member', canWriteTasks: true }));

  solovei = (await json(owner.post('/content/brands', { projectId: acme, name: 'Solovei', color: '#2563eb' }))).id;
  secret = (await json(owner.post('/content/brands', { projectId: gamma, name: 'Secret' }))).id;
  xAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@solovei' }))).id;
  secretAccount = (await json(owner.post(`/content/brands/${secret}/accounts`, { networkId: 'cnet_linkedin', handle: 'Secret' }))).id;
  rubric = (await json(owner.post(`/content/brands/${solovei}/rubrics`, { name: 'Analytics' }))).id;
  secretRubric = (await json(owner.post(`/content/brands/${secret}/rubrics`, { name: 'Product' }))).id;

  // Tomorrow, 09:00 New York: approved.
  const approved = await submit(await create({ topic: 'Approved post', publishAt: '2026-12-02T14:00:00Z' }));
  expect((await owner.post(`/content/items/${approved.id}/approve`, { version: approved.version })).status).toBe(200);
  items.approved = approved.id;
  // Tomorrow, 10:00: returned with a correction, the seller's.
  const returned = await submit(await create({ topic: 'Returned post', publishAt: '2026-12-02T15:00:00Z', assigneeId: id('sales') }));
  expect((await owner.post(`/content/items/${returned.id}/return`, { version: returned.version, comment: 'Fix the number' })).status).toBe(200);
  items.returned = returned.id;
  // Tomorrow, 23:30 – 04:30 UTC the day after: blocked, the seller's.
  items.blocked = (await create({ topic: 'Late thread', type: 'thread', publishAt: '2026-12-03T04:30:00Z', blocker: 'Waiting for the chart', assigneeId: id('sales') })).id;
  // Tomorrow, the agent's draft: listed for the people who approve, never sent to the agent.
  items.agents = (await create({ topic: 'Agent draft', publishAt: '2026-12-02T18:00:00Z', assigneeId: id('agent') })).id;
  // Today, 23:30 – 04:30 UTC tomorrow: not tomorrow.
  items.today = (await create({ topic: 'Tonight', publishAt: '2026-12-02T04:30:00Z' })).id;
  // The day after tomorrow, 00:30 – 05:30 UTC: not tomorrow either.
  items.dayAfter = (await create({ topic: 'Day after', publishAt: '2026-12-03T05:30:00Z' })).id;
  // Deleted: gone from the digest.
  const deleted = await create({ topic: 'Deleted', publishAt: '2026-12-02T16:00:00Z' });
  expect((await owner.del(`/content/items/${deleted.id}?version=${deleted.version}`)).status).toBe(200);
  // Tomorrow, in the private project's brand.
  items.secret = (await json(owner.post('/content/items', {
    accountId: secretAccount, rubricId: secretRubric, topic: 'Private launch', publishAt: '2026-12-02T16:00:00Z', parts: [{ body: 'Soon.' }],
  }))).id;

  // The seller reads their digest in the app only.
  await db.update(schema.users).set({ emailNotificationPrefs: { 'content.digest': false } }).where(eq(schema.users.id, id('sales')));
  await drain();
});

afterAll(async () => {
  // workspace_settings outlives resetDb(): leave it as the next file expects.
  await owner.patch('/settings/workspace', { timezone: 'Europe/Kyiv', contentDigestHour: 17 });
});

describe('the digest hour and the workspace time zone', () => {
  it('reads tomorrow as the next local day in the workspace zone', () => {
    expect(tomorrowWindow(AT_HOUR, NY)).toEqual({
      today: '2026-12-01', date: '2026-12-02', timeZone: NY,
      from: new Date('2026-12-02T05:00:00Z'), to: new Date('2026-12-03T05:00:00Z'),
    });
    // 01:00 UTC on 2026-12-02 is still the evening of 2026-12-01 in New York.
    expect(tomorrowWindow(new Date('2026-12-02T01:00:00Z'), NY).date).toBe('2026-12-02');
  });

  it('sends nothing before the hour, local time', async () => {
    expect(await runContentDigests(new Date('2026-12-01T21:59:00Z'))).toEqual({ due: false, recipients: 0, emitted: 0 });
    expect(await getDb().db.select().from(schema.contentDigestRuns)).toHaveLength(0);
  });
});

describe('who gets the digest', () => {
  it('queues one digest for each person who approves in a brand or is assigned tomorrow, and no one else', async () => {
    const run = await runContentDigests(AT_HOUR);
    expect(run).toEqual({ due: true, recipients: 5, emitted: 5 });
    const { db } = getDb();
    const runs = await db.select().from(schema.contentDigestRuns);
    expect(runs.map((r) => r.userId).sort()).toEqual([id('owner'), id('admin'), id('manager'), id('member'), id('sales')].sort());
    expect(new Set(runs.map((r) => r.localDate))).toEqual(new Set(['2026-12-01']));
    const events = await db.select().from(schema.events).where(eq(schema.events.type, 'content.digest_due'));
    expect(events).toHaveLength(5);
    // The event says who and which day; the list is read when the notification is written.
    expect(events.find((e) => e.aggregateId === id('sales'))!.payload).toEqual({
      userId: id('sales'), localDate: '2026-12-01', date: '2026-12-02', timeZone: NY,
    });
  });

  it('lists every publication of tomorrow in the brands a person approves in, grouped by brand', async () => {
    await drain();
    const all = await digests();
    expect(all.map((d) => d.userId).sort()).toEqual([id('owner'), id('admin'), id('manager'), id('member'), id('sales')].sort());
    const tomorrowSolovei = [items.approved!, items.returned!, items.blocked!, items.agents!].sort();
    const byUser = (key: string) => all.find((d) => d.userId === id(key))!.payload;

    // Projects.write runs every workspace project: the admin and the manager approve in Acme, not in private Gamma.
    for (const key of ['admin', 'manager'] as const) {
      expect(byUser(key).brands.map((b) => b.name)).toEqual(['Solovei']);
      expect(itemIds(byUser(key))).toEqual(tomorrowSolovei);
    }
    // The owner and the member also run Gamma.
    for (const key of ['owner', 'member'] as const) {
      expect(byUser(key).brands.map((b) => b.name).sort()).toEqual(['Secret', 'Solovei']);
      expect(itemIds(byUser(key))).toEqual([...tomorrowSolovei, items.secret!].sort());
      expect(byUser(key).projectIds.sort()).toEqual([acme, gamma].sort());
    }
    const owners = byUser('owner');
    expect(owners).toMatchObject({ date: '2026-12-02', timeZone: NY, total: 5, notApproved: 4 });
    const soloveiOfOwner = owners.brands.find((b) => b.id === solovei)!;
    expect(soloveiOfOwner.color).toBe('#2563eb');
    // In time order: 09:00, 10:00, 13:00, 23:30.
    expect(soloveiOfOwner.items.map((i) => i.topic)).toEqual(['Approved post', 'Returned post', 'Agent draft', 'Late thread']);
  });

  it('gives someone who does not approve only the publications assigned to them', async () => {
    const sales = (await digests()).find((d) => d.userId === id('sales'))!.payload;
    expect(itemIds(sales)).toEqual([items.returned!, items.blocked!].sort());
    expect(sales.projectIds).toEqual([acme]);
  });

  it('leaves out agents, guests and people with nothing tomorrow', async () => {
    const got = new Set((await digests()).map((d) => d.userId));
    for (const key of ['agent', 'guest', 'finance', 'hr'] as const) expect(got.has(id(key))).toBe(false);
  });
});

describe('what the digest says', () => {
  it('flags everything not approved, and says why', async () => {
    const owners = (await digests()).find((d) => d.userId === id('owner'))!.payload;
    const item = (itemId: string) => owners.brands.flatMap((b) => b.items).find((i) => i.id === itemId)!;
    expect(item(items.approved!)).toMatchObject({
      status: 'approved', notApproved: false, returned: false, blocked: false,
      account: '@solovei', network: 'x', type: 'post', publishAt: '2026-12-02T14:00:00.000Z',
    });
    expect(item(items.returned!)).toMatchObject({ status: 'draft', notApproved: true, returned: true, blocked: false });
    expect(item(items.blocked!)).toMatchObject({ status: 'draft', notApproved: true, blocked: true, type: 'thread' });
    expect(item(items.agents!)).toMatchObject({ status: 'draft', notApproved: true });
    expect(item(items.secret!)).toMatchObject({ account: 'Secret', network: 'linkedin', notApproved: true });
    // Topics, never the text.
    expect(JSON.stringify(owners)).not.toContain('Calls, analysed.');
  });

  it('opens tomorrow in the plan\'s day list', () => {
    expect(notificationPath('content.digest', { date: '2026-12-02' })).toBe('/content?mode=list&date=2026-12-02');
  });

  it('emails it through the usual notification path, unless the person turned the email off', async () => {
    const { db } = getDb();
    // The digest's own emails: the seller also had one for the return, from the set-up.
    const deliveries = (await db.select().from(schema.emailDeliveries)).filter((d) => d.idempotencyKey.endsWith(':content.digest'));
    const to = deliveries.map((d) => d.to).sort();
    expect(to).toEqual(['admin@test.local', 'manager@test.local', 'member@test.local', 'owner@test.local']);
    const owners = deliveries.find((d) => d.to === 'owner@test.local')!;
    expect(owners.subject).toBe('Tomorrow\'s publications: 5, 4 not approved');
    expect(owners.body).toContain('5 publications are planned for 2026-12-02, and 4 of them are not approved yet.');
    expect(owners.body).toContain('/content?mode=list&date=2026-12-02');
  });
});

describe('once a day', () => {
  it('sends nobody a second digest the same day, however often the job runs', async () => {
    expect(await runContentDigests(new Date('2026-12-01T23:10:00Z'))).toEqual({ due: true, recipients: 0, emitted: 0 });
    expect(await runContentDigests(new Date('2026-12-02T04:10:00Z'))).toEqual({ due: true, recipients: 0, emitted: 0 });
    await drain();
    expect(await digests()).toHaveLength(5);
  });

  it('reaches someone who had nothing at the hour once they do, later the same evening', async () => {
    const late = await create({ topic: 'Added late', publishAt: '2026-12-02T20:00:00Z', assigneeId: id('finance') });
    items.late = late.id;
    expect(await runContentDigests(new Date('2026-12-02T00:10:00Z'))).toEqual({ due: true, recipients: 1, emitted: 1 });
    await drain();
    const finance = (await digests()).filter((d) => d.userId === id('finance'));
    expect(finance).toHaveLength(1);
    expect(itemIds(finance[0]!.payload)).toEqual([late.id]);
  });

  it('starts again the next local day, for the day after', async () => {
    // 2026-12-02 17:10 in New York: tomorrow is 2026-12-03, with the 00:30 item on it.
    const next = await runContentDigests(new Date('2026-12-02T22:10:00Z'));
    expect(next.due).toBe(true);
    expect(next.emitted).toBe(4);
    await drain();
    const { db } = getDb();
    const runs = await db.select().from(schema.contentDigestRuns).where(eq(schema.contentDigestRuns.localDate, '2026-12-02'));
    expect(runs.map((r) => r.userId).sort()).toEqual([id('owner'), id('admin'), id('manager'), id('member')].sort());
    const owners = (await digests()).filter((d) => d.userId === id('owner')).map((d) => d.payload);
    expect(owners.map((p) => p.date).sort()).toEqual(['2026-12-02', '2026-12-03']);
    expect(itemIds(owners.find((p) => p.date === '2026-12-03')!)).toEqual([items.dayAfter!]);
  });
});

describe('the configured hour', () => {
  it('is a workspace setting: an hour of the day, changed by settings.manage', async () => {
    expect((await json(owner.get('/settings/workspace'))).contentDigestHour).toBe(17);
    expect((await owner.patch('/settings/workspace', { contentDigestHour: 24 })).status).toBe(400);
    expect((await owner.patch('/settings/workspace', { contentDigestHour: -1 })).status).toBe(400);
    expect((await as('member').patch('/settings/workspace', { contentDigestHour: 8 })).status).toBe(403);
    expect((await owner.patch('/settings/workspace', { contentDigestHour: 9 })).status).toBe(200);
    expect((await json(owner.get('/settings/workspace'))).contentDigestHour).toBe(9);
  });

  it('sends at that hour of the workspace day', async () => {
    await create({ topic: 'Friday post', publishAt: '2026-12-04T15:00:00Z' });
    // 2026-12-03 08:30 in New York: before nine.
    expect((await runContentDigests(new Date('2026-12-03T13:30:00Z'))).due).toBe(false);
    // 09:05.
    expect(await runContentDigests(new Date('2026-12-03T14:05:00Z'))).toEqual({ due: true, recipients: 4, emitted: 4 });
    await owner.patch('/settings/workspace', { contentDigestHour: 17 });
  });
});

describe('the bell', () => {
  it('shows the digest to its reader, and hides it once they lose one of its projects', async () => {
    const mine = async (key: string) => ((await json(as(key).get('/notifications'))).data as Array<{ type: string; payload: ContentDigestPayload }>)
      .filter((n) => n.type === 'content.digest');
    const before = await mine('member');
    expect(before.some((n) => n.payload.projectIds.includes(gamma))).toBe(true);
    expect((await owner.del(`/projects/${gamma}/members/${id('member')}`)).status).toBeLessThan(300);
    const after = await mine('member');
    // The digests naming Gamma are hidden; the ones of Acme alone stay.
    expect(after.some((n) => n.payload.projectIds.includes(gamma))).toBe(false);
    expect(after.length).toBeGreaterThan(0);
    // Hidden, not deleted.
    const { db } = getDb();
    const rows = await db.select().from(schema.notifications)
      .where(and(eq(schema.notifications.userId, id('member')), inArray(schema.notifications.type, ['content.digest'])));
    expect(rows.length).toBe(before.length);
  });

  it('hides the digest from someone who has since become a guest, still on the project', async () => {
    const { db } = getDb();
    const roleOf = async (key: string) => (await db.select({ roleId: schema.users.roleId }).from(schema.users)
      .where(eq(schema.users.id, id(key))))[0]!.roleId;
    const bell = async () => json(as('member').get('/notifications')) as Promise<{
      data: Array<{ id: string; type: string; readAt: string | null }>; unread: number;
    }>;
    const before = await bell();
    const shown = before.data.filter((n) => n.type === 'content.digest');
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.some((n) => !n.readAt)).toBe(true);

    // The member keeps their place on Acme (its admin) but now holds the guest role.
    const memberRole = await roleOf('member');
    expect((await owner.patch(`/users/${id('member')}/role`, { roleId: await roleOf('guest') })).status).toBe(200);
    try {
      const after = await bell();
      expect(after.data.some((n) => n.type === 'content.digest')).toBe(false);
      // The unread count leaves them out too.
      expect(after.unread).toBe(before.unread - shown.filter((n) => !n.readAt).length);
      // A stale bell cannot mark one read, one by one or all at once.
      const unreadDigest = shown.find((n) => !n.readAt)!;
      expect((await as('member').post(`/notifications/${unreadDigest.id}/read`, {})).status).toBe(200);
      expect((await as('member').post('/notifications/read-all', {})).status).toBe(200);
      const [row] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, unreadDigest.id));
      expect(row!.readAt).toBeNull();
    } finally {
      expect((await owner.patch(`/users/${id('member')}/role`, { roleId: memberRole })).status).toBe(200);
    }
    // The role back, the digests come back as they were.
    const restored = (await bell()).data.filter((n) => n.type === 'content.digest');
    expect(restored.map((n) => n.id).sort()).toEqual(shown.map((n) => n.id).sort());
  });
});
