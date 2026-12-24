/**
 * Publishing by hand (plan 2026-12-24-004, U3, R9, R10): the queue of what is
 * approved and due by the workspace's day, with the approved snapshot, and
 * one reminder at a publication's time to whoever publishes it.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, and, eq } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addProjectMember, createAgent, drainOutbox } from './agents-helpers';
import { runPublishReminders } from '../domains/content/publishing';

vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async () => ({}) }) } }));

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let project: string;
let brand: string;
let account: string;
let agentId: string;

const as = (key: string) => reqAs(users[key]!.cookie);
const id = (key: string) => users[key]!.userId;
const HOUR = 3_600_000;
const inHours = (h: number) => new Date(Date.now() + h * HOUR);

/** An approved publication for `at`, written by `author` and approved by the owner: before its time, or `late`, now. */
async function approved(topic: string, at: Date, opts: { author?: string; assigneeId?: string; late?: boolean } = {}): Promise<{ id: string; version: number }> {
  const author = as(opts.author ?? 'member');
  const inTime = at < new Date() && !opts.late;
  const item = await json(author.post('/content/items', {
    accountId: account, topic, publishAt: (inTime ? inHours(1) : at).toISOString(), parts: [{ body: `${topic}.` }], ...(opts.assigneeId ? { assigneeId: opts.assigneeId } : {}),
  }));
  const sent = await json(author.post(`/content/items/${item.id}/submit`, { version: item.version }));
  const done = await json(as('owner').post(`/content/items/${item.id}/approve`, { version: sent.version }));
  expect(done.status).toBe('approved');
  if (!inTime) return { id: item.id, version: done.version };
  // Its time came since.
  const [row] = await getDb().db.update(schema.contentItems).set({ publishAt: at }).where(eq(schema.contentItems.id, item.id)).returning();
  return { id: item.id, version: row!.version };
}
/** Late approvals are told of together, once no more has come for ten minutes. */
const quiet = () => inHours(11 / 60);

const reminders = async () => (await getDb().db.select().from(schema.notifications).where(eq(schema.notifications.type, 'content.publish_due')))
  .map((n) => ({ userId: n.userId, itemId: (n.payload as { itemId: string }).itemId }));

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  const type = await json(as('owner').post('/project-types', { name: 'Marketing', revenueSource: 'none' }));
  project = (await json(as('owner').post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  await addProjectMember(users, project, id('member'));
  await addProjectMember(users, project, id('guest'));
  const made = await json(as('owner').post('/content/brands', { projectId: project, name: 'Solovei', accounts: [{ networkId: 'cnet_x', handle: '@solovei' }] }));
  brand = made.id;
  account = made.accounts[0].id;
  agentId = (await createAgent(users, { name: 'Publisher' })).id;
  await addProjectMember(users, project, agentId);
});

beforeEach(async () => {
  const { db } = getDb();
  await db.delete(schema.contentItems);
  await db.delete(schema.notifications);
});

describe('the queue', () => {
  it('holds what is approved and overdue or due today where the workspace is, as snapshots, and the next days apart', async () => {
    // 23:30 today in Kyiv, and half an hour into tomorrow there.
    await as('owner').patch('/settings/workspace', { timezone: 'Europe/Kyiv' });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date());
    const { zonedInstant } = await import('@ordi/shared');
    const lateToday = zonedInstant(today, '23:30', 'Europe/Kyiv');
    const old = await approved('Overdue', inHours(-50));
    const late = await approved('Late today', lateToday);
    const next = await approved('Tomorrow', new Date(lateToday.getTime() + HOUR));
    await approved('Next month', inHours(24 * 30));
    // Written, and even due, but nobody approved it.
    await as('member').post('/content/items', { accountId: account, topic: 'A draft', publishAt: inHours(-1).toISOString(), parts: [{ body: 'x' }] });

    const q = await json(as('member').get('/content/publish-queue'));
    expect(q).toMatchObject({ date: today, timeZone: 'Europe/Kyiv', moreDue: false });
    expect(q.due.map((i: { id: string }) => i.id)).toEqual([old.id, late.id]);
    expect(q.later.map((i: { id: string }) => i.id)).toEqual([next.id]);
    expect(q.due[0].snapshot.parts).toEqual([{ body: 'Overdue.' }]);
    expect(q.due[0].snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    expect(q.later[0].snapshot).toBeUndefined();

    // Its author publishes it: theirs once its time has come. The owner, who approved it, is not asked to.
    expect(q.yours).toEqual([old.id]);
    expect((await json(as('owner').get('/content/publish-queue'))).yours).toEqual([]);

    // Marked published with the hash it came with, it leaves the queue.
    expect((await as('member').post(`/content/items/${old.id}/published`, { url: 'https://x.com/solovei/status/1', snapshotHash: q.due[0].snapshotHash })).status).toBe(200);
    expect((await json(as('member').get(`/content/publish-queue?brandId=${brand}`))).due.map((i: { id: string }) => i.id)).toEqual([late.id]);
  });

  it('drops a publication edited since its approval', async () => {
    const item = await approved('Edited', inHours(-1));
    await as('member').patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Other words.' }] });
    expect((await json(as('member').get('/content/publish-queue'))).due).toEqual([]);
  });

  it('is not a guest\'s, and holds nothing of a project one cannot open', async () => {
    await approved('Secret', inHours(-1));
    expect((await as('guest').get('/content/publish-queue')).status).toBe(403);
    await as('owner').patch(`/projects/${project}`, { visibility: 'private' });
    expect((await json(as('sales').get('/content/publish-queue'))).due).toEqual([]);
    await as('owner').patch(`/projects/${project}`, { visibility: 'workspace' });
  });
});

describe('the reminder', () => {
  it('goes once, at the time, to the assignee, or to the author when nobody is assigned', async () => {
    const mine = await approved('Mine', inHours(-0.1));
    const given = await approved('Given', inHours(-0.1), { assigneeId: id('owner') });
    await approved('Later', inHours(2));

    // Two workers at once, and one after: each publication is claimed by one of them.
    const [a, b] = await Promise.all([runPublishReminders(), runPublishReminders()]);
    expect(a.reminded + b.reminded).toBe(2);
    expect((await runPublishReminders()).reminded).toBe(0);
    await drainOutbox();
    expect((await reminders()).sort((a, b) => a.itemId.localeCompare(b.itemId))).toEqual(
      [{ userId: id('member'), itemId: mine.id }, { userId: id('owner'), itemId: given.id }].sort((a, b) => a.itemId.localeCompare(b.itemId)),
    );
    // The bell shows it, named by its brand and title.
    const bell = await json(as('member').get('/notifications'));
    expect(bell.data.find((n: { type: string }) => n.type === 'content.publish_due').payload).toMatchObject({ ref: 'Solovei', title: 'Mine' });
  });

  it('does not go for one an agent publishes, one a day old, or one that is not approved', async () => {
    await approved('The agent\'s', inHours(-0.1), { assigneeId: agentId });
    await approved('Missed', inHours(-25));
    await as('member').post('/content/items', { accountId: account, topic: 'A draft', publishAt: inHours(-0.1).toISOString(), parts: [{ body: 'x' }] });
    expect((await runPublishReminders()).reminded).toBe(0);
  });

  it('goes to the approver when the author is an agent, and again for another time', async () => {
    const { db } = getDb();
    const item = await approved('Written by an agent', inHours(-0.2));
    await db.update(schema.contentItems).set({ createdBy: agentId }).where(eq(schema.contentItems.id, item.id));
    await runPublishReminders();
    await drainOutbox();
    expect(await reminders()).toEqual([{ userId: id('owner'), itemId: item.id }]);
    await db.update(schema.contentItems).set({ publishAt: inHours(-0.05) }).where(eq(schema.contentItems.id, item.id));
    expect((await runPublishReminders()).reminded).toBe(1);
  });

  it('goes to whoever publishes it when it is written, never to a guest or someone who left the project', async () => {
    const { db } = getDb();
    const moved = await approved('Moved', inHours(-0.1));
    // A guest may be the assignee, but cannot mark it published.
    await approved('A guest\'s', inHours(-0.1), { assigneeId: id('guest') });
    expect((await runPublishReminders()).reminded).toBe(1);
    await db.update(schema.contentItems).set({ assigneeId: id('owner') }).where(eq(schema.contentItems.id, moved.id));
    await drainOutbox();
    expect(await reminders()).toEqual([{ userId: id('owner'), itemId: moved.id }]);

    // The author can no longer open the project: whoever approved it publishes it.
    const left = await approved('Left', inHours(-0.1));
    const membership = and(eq(schema.projectMembers.projectId, project), eq(schema.projectMembers.userId, id('member')));
    await as('owner').patch(`/projects/${project}`, { visibility: 'private' });
    const [row] = await db.delete(schema.projectMembers).where(membership).returning();
    await runPublishReminders();
    await drainOutbox();
    expect(await reminders()).toContainEqual({ userId: id('owner'), itemId: left.id });
    await db.insert(schema.projectMembers).values(row!);
    await as('owner').patch(`/projects/${project}`, { visibility: 'workspace' });
  });

  it('is given back when the approval was withdrawn before it was written, and goes once it is approved again', async () => {
    const at = inHours(-0.1);
    const item = await approved('Again', at);
    await runPublishReminders();
    const draft = await json(as('member').patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Other words.' }] }));
    await drainOutbox();
    expect(await reminders()).toEqual([]);
    const sent = await json(as('member').post(`/content/items/${item.id}/submit`, { version: draft.version }));
    await as('owner').post(`/content/items/${item.id}/approve`, { version: sent.version });
    expect((await runPublishReminders(quiet())).reminded).toBe(1);
    await drainOutbox();
    expect(await reminders()).toEqual([{ userId: id('member'), itemId: item.id }]);
  });

  it('is not sent to an outgoing webhook, even one subscribed to it', async () => {
    const { db } = getDb();
    await drainOutbox();
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (u: string) => { calls.push(String(u)); return new Response('ok'); }) as typeof fetch;
    try {
      await db.insert(schema.webhookSubscriptions).values({ id: 'wh-publish', url: 'https://hooks.test/x', secret: 's', eventTypes: ['content.publish_due', 'content.approved'], active: true, createdBy: id('owner') });
      await approved('Hooked', inHours(-0.1));
      await runPublishReminders();
      await drainOutbox();
      expect(calls).toEqual(['https://hooks.test/x']); // content.approved alone
    } finally {
      globalThis.fetch = real;
      await db.delete(schema.webhookDeliveries);
      await db.delete(schema.webhookSubscriptions);
    }
  });

  it('says nothing about one published or withdrawn between the claim and the notification', async () => {
    const item = await approved('Quick', inHours(-0.1));
    await runPublishReminders();
    const card = await json(as('member').get(`/content/items/${item.id}`));
    await as('member').post(`/content/items/${item.id}/published`, { url: 'https://x.com/solovei/status/2', snapshotHash: card.snapshotHash });
    await drainOutbox();
    expect(await reminders()).toEqual([]);
  });
});

describe('the reminder of one approved after its time', () => {
  const told = async () => (await getDb().db.select().from(schema.notifications).where(eq(schema.notifications.type, 'content.publish_due')))
    .map((n) => ({ userId: n.userId, entityRef: n.entityRef, payload: n.payload as Record<string, unknown> }));
  const remind = async (now = quiet()) => { const r = await runPublishReminders(now); await drainOutbox(); return r.reminded; };

  it('goes once, however late it is, and one approved in time is still not reminded of a day later', async () => {
    const late = await approved('Answered late', inHours(-50), { late: true });
    await approved('In time', inHours(-50));
    const counts = await Promise.all([runPublishReminders(quiet()), runPublishReminders(quiet())]);
    expect(counts[0].reminded + counts[1].reminded).toBe(1);
    await drainOutbox();
    expect(await remind()).toBe(0);
    expect(await told()).toEqual([{ userId: id('member'), entityRef: 'Solovei', payload: expect.objectContaining({ itemId: late.id, late: true, title: 'Answered late' }) }]);
    const [mail] = (await getDb().db.select().from(schema.emailDeliveries).orderBy(schema.emailDeliveries.createdAt)).filter((m) => m.idempotencyKey.endsWith(':content.publish_due')).slice(-1);
    expect(mail!.subject).toBe('Approved after its time, ready to publish: Solovei');
  });

  it('tells a person of a whole sitting in one message, after it is over', async () => {
    const { db } = getDb();
    await approved('One', inHours(-50), { late: true });
    await approved('Two', inHours(-2), { late: true });
    await approved('Three', inHours(-0.1), { late: true });
    const other = await approved('Given', inHours(-3), { late: true, assigneeId: id('owner') });
    expect(await remind(inHours(5 / 60))).toBe(0);
    expect(await remind()).toBe(4);
    const rows = await told();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.userId === id('member'))).toEqual({ userId: id('member'), entityRef: null, payload: { late: true, count: 3, projectIds: [project] } });
    // As the digest, it is not shown to somebody who can no longer open the project.
    const bell = async () => (await json(as('member').get('/notifications'))).data.length;
    expect(await bell()).toBe(1);
    await as('owner').patch(`/projects/${project}`, { visibility: 'private' });
    const [membership] = await db.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, project), eq(schema.projectMembers.userId, id('member')))).returning();
    expect(await bell()).toBe(0);
    await db.insert(schema.projectMembers).values(membership!);
    await as('owner').patch(`/projects/${project}`, { visibility: 'workspace' });
    expect(rows.find((r) => r.userId === id('owner'))!.payload).toMatchObject({ itemId: other.id });

    // A sitting that goes on and on is not waited out for more than an hour.
    await db.delete(schema.notifications);
    const first = await approved('First', inHours(-5), { late: true });
    await approved('Last', inHours(-5), { late: true });
    await db.update(schema.contentItemApprovals).set({ createdAt: inHours(-1) }).where(eq(schema.contentItemApprovals.itemId, first.id));
    await db.update(schema.events).set({ occurredAt: inHours(-1) }).where(and(eq(schema.events.aggregateId, first.id), eq(schema.events.type, 'content.approved')));
    expect(await remind(new Date())).toBe(2);
  });

  it('leaves alone what was waiting before ordi told of late approvals', async () => {
    const old = await approved('Old', inHours(-50), { late: true });
    await getDb().db.update(schema.events).set({ payload: { itemId: old.id } }).where(and(eq(schema.events.aggregateId, old.id), eq(schema.events.type, 'content.approved')));
    expect(await remind()).toBe(0);
  });

  it('goes again when it was reminded of at its time, then changed and approved anew', async () => {
    const item = await approved('Twice', inHours(-30 / 60));
    expect(await remind(new Date())).toBe(1);
    const draft = await json(as('member').patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Better.' }] }));
    const sent = await json(as('member').post(`/content/items/${item.id}/submit`, { version: draft.version }));
    await as('owner').post(`/content/items/${item.id}/approve`, { version: sent.version });
    expect(await remind()).toBe(1);
    expect(await remind()).toBe(0);
    expect((await told()).map((r) => r.payload.late ?? false).sort()).toEqual([false, true]);
  });

  it('says nothing for an approval that was replaced before the message was written, and once for the one that stands', async () => {
    const item = await approved('Replaced', inHours(-30), { late: true });
    const again = async (version: number, body: string) => {
      const draft = await json(as('member').patch(`/content/items/${item.id}`, { version, parts: [{ body }] }));
      const sent = await json(as('member').post(`/content/items/${item.id}/submit`, { version: draft.version }));
      return json(as('owner').post(`/content/items/${item.id}/approve`, { version: sent.version }));
    };
    expect((await runPublishReminders(quiet())).reminded).toBe(1);
    await again(item.version, 'Better.');
    await drainOutbox();
    expect(await told()).toEqual([]);
    expect(await remind()).toBe(1);
    expect(await remind()).toBe(0);
    expect(await told()).toHaveLength(1);
  });

  it('is not lost when nothing ran for days after the approval', async () => {
    await approved('Down', inHours(-50), { late: true });
    expect(await remind(inHours(72))).toBe(1);
  });

  it('names the one that is left when the rest is published meanwhile, and follows one given to somebody else', async () => {
    const done = await approved('Done', inHours(-30), { late: true });
    const left = await approved('Left over', inHours(-30), { late: true });
    const given = await approved('Given on', inHours(-30), { late: true });
    expect((await runPublishReminders(quiet())).reminded).toBe(3);
    const card = await json(as('member').get(`/content/items/${done.id}`));
    await as('member').post(`/content/items/${done.id}/published`, { url: 'https://x.com/solovei/status/3', snapshotHash: card.snapshotHash });
    await getDb().db.update(schema.contentItems).set({ assigneeId: id('owner') }).where(eq(schema.contentItems.id, given.id));
    await drainOutbox();
    expect(await told()).toMatchObject([{ userId: id('member'), payload: { itemId: left.id, title: 'Left over' } }]);
    expect(await remind()).toBe(1);
    expect((await told()).find((r) => r.userId === id('owner'))!.payload).toMatchObject({ itemId: given.id });
  });
});
