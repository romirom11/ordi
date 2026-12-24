/**
 * The Inbox: what waits on a person – questions put to them, agent runs that
 * stopped on their work, their mentions and their leave approvals – and,
 * above all, nothing from a project they cannot open now. Its badge also
 * counts the publications they review and publish, as the page lists them.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { getDb, schema, eq, desc } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, reqAs, json, app } from './helpers';
import { setupWorkspace, addProjectMember, createAgent, drainOutbox, type Workspace } from './agents-helpers';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Workspace;
let privId: string;
let agentId: string;

const owner = () => reqAs(users.owner!.cookie);
const member = () => reqAs(users.member!.cookie);

const mentionDoc = (userId: string, text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: userId } }, { type: 'text', text }] }],
});

async function newTask(projectId: string, input: Record<string, unknown> = {}): Promise<{ id: string; ref: string }> {
  const res = await owner().post('/tasks', { projectId, title: 'Inbox work', ...input });
  expect(res.status).toBe(201);
  return json(res);
}

async function insertRun(taskId: string, projectId: string, status: string, createdAt = new Date()) {
  const id = ulid();
  await getDb().db.insert(schema.agentRuns).values({
    id, agentUserId: agentId, taskId, projectId, trigger: 'assigned', status, runtime: 'claude_code',
    error: status === 'failed' ? 'It broke' : null, createdAt, updatedAt: createdAt,
  });
  return id;
}

const inboxOf = (cookie: string) => json(reqAs(cookie).get('/inbox'));
const countOf = (cookie: string) => json(reqAs(cookie).get('/inbox/count'));

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'INB');
  const type = await json(owner().post('/project-types', { name: 'Private type', revenueSource: 'none' }));
  privId = (await json(owner().post('/projects', { name: 'Private', key: 'PRV', projectTypeId: type.id, visibility: 'private' }))).id;
  await addProjectMember(users, privId, users.member!.userId, 'member');
  agentId = (await createAgent(users)).id;
  await addProjectMember(users, ws.projectId, agentId, 'member');
  await addProjectMember(users, privId, agentId, 'member');
});

describe('waiting on you', () => {
  it('lists the open questions put to me and counts them on the badge', async () => {
    const t = await newTask(ws.projectId, { assigneeIds: [users.member!.userId] });
    await owner().post(`/tasks/${t.id}/question`, { question: 'Ready to ship?' });
    const box = await inboxOf(users.member!.cookie);
    expect(box.waitingOnYou.map((q: { task: { id: string } }) => q.task.id)).toContain(t.id);
    expect(box.waitingOnYou.find((q: { task: { id: string } }) => q.task.id === t.id)).toMatchObject({
      question: 'Ready to ship?', askedBy: { id: users.owner!.userId }, task: { ref: t.ref, projectId: ws.projectId },
    });
    expect((await countOf(users.member!.cookie)).waitingOnYou).toBeGreaterThanOrEqual(1);
    // Answered, it leaves the Inbox.
    await member().post(`/tasks/${t.id}/comments`, { body: mentionDoc(users.owner!.userId, ' yes') });
    const after = await inboxOf(users.member!.cookie);
    expect(after.waitingOnYou.map((q: { task: { id: string } }) => q.task.id)).not.toContain(t.id);
  });
});

describe('agent stopped', () => {
  it('shows a failed or parked run on my task, and not one a later run has fixed', async () => {
    const failed = await newTask(ws.projectId, { assigneeIds: [users.member!.userId, agentId] });
    const parked = await newTask(ws.projectId, { reporterId: users.member!.userId });
    const fixed = await newTask(ws.projectId, { assigneeIds: [users.member!.userId] });
    const notMine = await newTask(ws.projectId, { reporterId: users.owner!.userId });
    const failedRun = await insertRun(failed.id, ws.projectId, 'failed');
    const parkedRun = await insertRun(parked.id, ws.projectId, 'waiting_quota');
    await insertRun(fixed.id, ws.projectId, 'failed', new Date(Date.now() - 60_000));
    await insertRun(fixed.id, ws.projectId, 'succeeded');
    await insertRun(notMine.id, ws.projectId, 'failed');
    const box = await inboxOf(users.member!.cookie);
    const ids = box.agentStopped.map((r: { id: string }) => r.id);
    expect(ids).toEqual(expect.arrayContaining([failedRun, parkedRun]));
    const tasksShown = box.agentStopped.map((r: { task: { id: string } }) => r.task.id);
    expect(tasksShown).not.toContain(fixed.id);
    expect(tasksShown).not.toContain(notMine.id);
    expect(box.agentStopped.find((r: { id: string }) => r.id === failedRun)).toMatchObject({ status: 'failed', error: 'It broke', agent: { id: agentId } });
  });

  it('keeps a run that is still stopped, however long ago it started', async () => {
    const t = await newTask(ws.projectId, { assigneeIds: [users.member!.userId] });
    const old = await insertRun(t.id, ws.projectId, 'waiting_quota', new Date(Date.now() - 60 * 86_400_000));
    const box = await inboxOf(users.member!.cookie);
    expect(box.agentStopped.map((r: { id: string }) => r.id)).toContain(old);
  });

  it('shows the runs of an agent I own', async () => {
    const created = await json(owner().post('/external-agents', { name: 'Owned bot', ownerUserId: users.manager!.userId }));
    const t = await newTask(ws.projectId, { reporterId: users.owner!.userId });
    const id = ulid();
    await getDb().db.insert(schema.agentRuns).values({
      id, agentUserId: created.id, taskId: t.id, projectId: ws.projectId, trigger: 'assigned', status: 'failed', runtime: 'claude_code',
    });
    const box = await inboxOf(users.manager!.cookie);
    expect(box.agentStopped.map((r: { id: string }) => r.id)).toContain(id);
  });
});

describe('mentions', () => {
  it('lists my recent mentions on tasks', async () => {
    const t = await newTask(ws.projectId);
    await owner().post(`/tasks/${t.id}/comments`, { body: mentionDoc(users.member!.userId, ' have a look') });
    await drainOutbox();
    const box = await inboxOf(users.member!.cookie);
    expect(box.mentions.find((m: { payload: { taskId: string } }) => m.payload.taskId === t.id)).toMatchObject({
      type: 'comment.mentioned', ref: t.ref, actorName: 'Owner',
    });
  });

  it('drops a mention whose comment was deleted', async () => {
    const t = await newTask(ws.projectId);
    const c = await json(owner().post(`/tasks/${t.id}/comments`, { body: mentionDoc(users.member!.userId, ' never mind') }));
    await drainOutbox();
    const has = async () => (await inboxOf(users.member!.cookie)).mentions.some((m: { payload: { taskId: string } }) => m.payload.taskId === t.id);
    expect(await has()).toBe(true);
    await owner().del(`/comments/${c.id}`);
    expect(await has()).toBe(false);
  });
});

describe('approvals', () => {
  it('lists leave waiting on my decision and counts it', async () => {
    const { db } = getDb();
    const employeeId = ulid();
    const managerEmployeeId = ulid();
    const typeId = ulid();
    await db.insert(schema.employees).values({ id: managerEmployeeId, userId: users.manager!.userId, firstName: 'Marta', lastName: 'Manager' });
    await db.insert(schema.employees).values({ id: employeeId, userId: users.member!.userId, firstName: 'Mykola', lastName: 'Member', managerId: managerEmployeeId });
    await db.insert(schema.leaveTypes).values({ id: typeId, name: 'Vacation' });
    const leaveId = ulid();
    await db.insert(schema.leaveRequests).values({
      id: leaveId, employeeId, leaveTypeId: typeId, fromDate: '2026-12-01', toDate: '2026-12-05', status: 'pending', approverId: users.manager!.userId,
    });
    const box = await inboxOf(users.manager!.cookie);
    expect(box.approvals).toEqual([expect.objectContaining({ kind: 'leave', id: leaveId, employeeName: 'Mykola Member', leaveTypeName: 'Vacation' })]);
    // Decided on the approver's own card, where the leave card lists it.
    expect(box.approverEmployeeId).toBe(managerEmployeeId);
    expect((await countOf(users.manager!.cookie)).approvals).toBe(1);
    // Someone else's approvals are not mine.
    expect((await inboxOf(users.hr!.cookie)).approvals).toEqual([]);

    // Moved to another manager: the old one can no longer decide, so it leaves
    // their Inbox, dates and all.
    await db.update(schema.employees).set({ managerId: null }).where(eq(schema.employees.id, employeeId));
    expect((await inboxOf(users.manager!.cookie)).approvals).toEqual([]);
    expect((await countOf(users.manager!.cookie)).approvals).toBe(0);
  });
});

describe('private projects', () => {
  it('drop out of every section the moment I cannot open them', async () => {
    const t = await newTask(privId, { assigneeIds: [users.member!.userId] });
    await owner().post(`/tasks/${t.id}/question`, { question: 'Secret plan?' });
    await owner().post(`/tasks/${t.id}/comments`, { body: mentionDoc(users.member!.userId, ' about the secret') });
    const run = await insertRun(t.id, privId, 'failed');
    await drainOutbox();

    const before = await inboxOf(users.member!.cookie);
    expect(before.waitingOnYou.map((q: { task: { id: string } }) => q.task.id)).toContain(t.id);
    expect(before.agentStopped.map((r: { id: string }) => r.id)).toContain(run);
    expect(before.mentions.map((m: { payload: { taskId: string } }) => m.payload.taskId)).toContain(t.id);
    const countBefore = (await countOf(users.member!.cookie)).waitingOnYou;

    await owner().del(`/projects/${privId}/members/${users.member!.userId}`);
    const after = await inboxOf(users.member!.cookie);
    expect(JSON.stringify(after)).not.toContain(t.id);
    expect(JSON.stringify(after)).not.toContain('Secret plan');
    expect(JSON.stringify(after)).not.toContain('PRV-');
    expect((await countOf(users.member!.cookie)).waitingOnYou).toBe(countBefore - 1);
  });

  it('never shows someone else\'s questions, even on a workspace project', async () => {
    const t = await newTask(ws.projectId, { assigneeIds: [users.member!.userId] });
    await owner().post(`/tasks/${t.id}/question`, { question: 'For the member only' });
    expect(JSON.stringify(await inboxOf(users.manager!.cookie))).not.toContain('For the member only');
  });

  it('is a person\'s: an agent token is refused', async () => {
    const created = await json(owner().post('/external-agents', { name: 'Curious bot' }));
    const { token } = await json(owner().post(`/external-agents/${created.id}/tokens`, { expiresInDays: 30 }));
    const res = await app.request('/api/v1/inbox', { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(403);
  });
});

describe('publications on the badge', () => {
  let contentProject: string;
  let account: string;
  const HOUR = 3_600_000;
  const inHours = (h: number) => new Date(Date.now() + h * HOUR);
  const as = (key: string) => reqAs(users[key]!.cookie);
  /** The owner and a project member review; sales only reads the project; a guest of it reviews but does not publish. */
  const READERS = ['owner', 'member', 'sales', 'guest', 'hr'];

  async function inReview(topic: string, opts: { publishAt?: Date; assigneeId?: string } = {}): Promise<{ id: string; version: number }> {
    const item = await json(as('member').post('/content/items', {
      accountId: account, topic, publishAt: (opts.publishAt ?? inHours(1)).toISOString(), parts: [{ body: `${topic}.` }],
      ...(opts.assigneeId ? { assigneeId: opts.assigneeId } : {}),
    }));
    const sent = await json(as('member').post(`/content/items/${item.id}/submit`, { version: item.version }));
    expect(sent.status).toBe('in_review');
    return { id: item.id, version: sent.version };
  }

  /** Written by the member and approved by the owner before its time, which is `at`. */
  async function approved(topic: string, at: Date, opts: { assigneeId?: string } = {}): Promise<string> {
    const item = await inReview(topic, { publishAt: at < new Date() ? inHours(1) : at, ...opts });
    expect((await json(as('owner').post(`/content/items/${item.id}/approve`, { version: item.version }))).status).toBe('approved');
    if (at < new Date()) await getDb().db.update(schema.contentItems).set({ publishAt: at }).where(eq(schema.contentItems.id, item.id));
    return item.id;
  }

  /** The two numbers as the Inbox page arrives at them (web: useContentReviewQueue, usePublishQueue and pages/Inbox.tsx). */
  async function onThePage(key: string): Promise<{ review: number; toPublish: number }> {
    const list = await as(key).get('/content/items?status=in_review&undated=1&limit=500');
    const review = list.status === 200 ? ((await list.json()) as { data: Array<{ access: { review: boolean } }> }).data.filter((i) => i.access.review).length : 0;
    // The page asks for the queue only with projects.read; a guest is refused it.
    const res = await as(key).get('/content/publish-queue');
    const queue = res.status === 200 ? (await res.json()) as { due: Array<{ id: string }>; yours: string[] } : null;
    return { review, toPublish: queue ? queue.due.filter((i) => queue.yours.includes(i.id)).length : 0 };
  }

  /** The badge says what the page shows, for every kind of reader, and adds it up. */
  async function expectBadgeMatchesPage(): Promise<void> {
    for (const key of READERS) {
      const count = await countOf(users[key]!.cookie);
      expect({ key, review: count.review, toPublish: count.toPublish }).toEqual({ key, ...(await onThePage(key)) });
      expect(count.total).toBe(count.waitingOnYou + count.approvals + count.proposals + count.suggestions + count.review + count.toPublish);
    }
  }

  beforeAll(async () => {
    const type = await json(owner().post('/project-types', { name: 'Marketing', revenueSource: 'none' }));
    contentProject = (await json(owner().post('/projects', { name: 'Acme content', key: 'ACM', projectTypeId: type.id }))).id;
    await addProjectMember(users, contentProject, users.member!.userId);
    await addProjectMember(users, contentProject, users.guest!.userId);
    const brand = await json(owner().post('/content/brands', { projectId: contentProject, name: 'Solovei', accounts: [{ networkId: 'cnet_x', handle: '@solovei' }] }));
    account = brand.accounts[0].id;
  });

  beforeEach(async () => {
    const { db } = getDb();
    await db.delete(schema.contentChannels);
    await db.delete(schema.contentItems);
  });

  it('counts the publications in review for whoever may approve them, and for nobody else', async () => {
    await inReview('First');
    await inReview('Second');
    // Not in review: a draft, and one already approved.
    await as('member').post('/content/items', { accountId: account, topic: 'A draft', publishAt: inHours(2).toISOString(), parts: [{ body: 'x' }] });
    await approved('Approved', inHours(3));

    const before = await countOf(users.owner!.cookie);
    expect(before).toMatchObject({ review: 2, toPublish: 0 });
    expect((await countOf(users.member!.cookie)).review).toBe(2);
    // A guest of the project reviews too.
    expect((await countOf(users.guest!.cookie)).review).toBe(2);
    // Sales reads the project and approves nothing; HR does not come near it.
    expect((await countOf(users.sales!.cookie)).review).toBe(0);
    expect((await countOf(users.hr!.cookie)).review).toBe(0);
    await expectBadgeMatchesPage();

    // Closed to the workspace, it is its members' alone; off the project, a guest sees none of it.
    await owner().patch(`/projects/${contentProject}`, { visibility: 'private' });
    await owner().del(`/projects/${contentProject}/members/${users.guest!.userId}`);
    try {
      expect((await countOf(users.member!.cookie)).review).toBe(2);
      expect((await countOf(users.guest!.cookie)).review).toBe(0);
      await expectBadgeMatchesPage();
    } finally {
      await owner().patch(`/projects/${contentProject}`, { visibility: 'workspace' });
      await addProjectMember(users, contentProject, users.guest!.userId);
    }
  });

  it('counts an approved publication whose time has come for whoever publishes it, and not one still ahead', async () => {
    await approved('Due', inHours(-1));
    await approved('Later today or tomorrow', inHours(2));
    await approved('Given to the owner', inHours(-2), { assigneeId: users.owner!.userId });
    // Due, but nobody approved it.
    await inReview('Still in review', { publishAt: inHours(1) });

    // Its author publishes the first; the owner the one assigned to them, not the one they only approved.
    expect(await countOf(users.member!.cookie)).toMatchObject({ review: 1, toPublish: 1 });
    expect(await countOf(users.owner!.cookie)).toMatchObject({ review: 1, toPublish: 1 });
    // A guest reviews but does not publish; sales does neither.
    expect(await countOf(users.guest!.cookie)).toMatchObject({ review: 1, toPublish: 0 });
    expect(await countOf(users.sales!.cookie)).toMatchObject({ review: 0, toPublish: 0 });
    await expectBadgeMatchesPage();
  });

  it('leaves out one ordi sends itself, until that fails', async () => {
    const { db } = getDb();
    const id = await approved('To the channel', inHours(-0.1));
    expect((await countOf(users.member!.cookie)).toPublish).toBe(1);
    // The account was connected before the approval: ordi sends it at its time.
    await db.insert(schema.contentChannels).values({ accountId: account, kind: 'telegram', token: 'x', chatId: '-100500', title: 'Solovei UA', botUsername: 'b', connectedAt: inHours(-48) });
    expect((await countOf(users.member!.cookie)).toPublish).toBe(0);
    await expectBadgeMatchesPage();

    const [approval] = await db.select().from(schema.contentItemApprovals).where(eq(schema.contentItemApprovals.itemId, id)).orderBy(desc(schema.contentItemApprovals.createdAt));
    await db.insert(schema.contentDeliveries).values({ id: ulid(), approvalId: approval!.id, itemId: id, accountId: account, chatId: '-100500', status: 'failed', error: 'The bot was removed', steps: 1 });
    expect((await countOf(users.member!.cookie)).toPublish).toBe(1);
    await expectBadgeMatchesPage();
  });

  /** How many SQL statements a call sends: drizzle's logger hears each one. */
  async function queriesOf(run: () => Promise<unknown>): Promise<number> {
    const session = (getDb().db as unknown as { session: { logger: { logQuery: (query: string, params: unknown[]) => void } } }).session;
    const quiet = session.logger;
    let sent = 0;
    session.logger = { logQuery: () => { sent++; } };
    try {
      await run();
    } finally {
      session.logger = quiet;
    }
    return sent;
  }

  it('asks the database the same number of questions for twenty due publications as for two', async () => {
    const { db } = getDb();
    const [me] = await db.select().from(schema.users).where(eq(schema.users.id, users.member!.userId));
    const [brandRow] = await db.select({ id: schema.contentBrands.id }).from(schema.contentBrands).where(eq(schema.contentBrands.projectId, contentProject));
    /** Written by somebody else, due an hour ago, approved by the member: theirs to publish only when its author cannot. */
    const plant = async (n: number, authorWrites: boolean) => {
      const [author, item] = [ulid(), ulid()];
      await db.insert(schema.users).values({ id: author, email: `author-${author}@test.local`, name: `Author ${n}`, passwordHash: me!.passwordHash, roleId: me!.roleId });
      if (authorWrites) await db.insert(schema.projectMembers).values({ projectId: contentProject, userId: author, role: 'member' });
      await db.insert(schema.contentItems).values({ id: item, brandId: brandRow!.id, accountId: account, status: 'approved', topic: `Planted ${n}`, publishAt: inHours(-1), createdBy: author });
      await db.insert(schema.contentItemParts).values({ id: ulid(), itemId: item, position: 0, body: `Planted ${n}.` });
      // An older approval too: only the latest one counts.
      await db.insert(schema.contentItemApprovals).values({ id: ulid(), itemId: item, approverId: users.owner!.userId, snapshot: {}, snapshotHash: 'old', itemVersion: 1, createdAt: inHours(-3) });
      await db.insert(schema.contentItemApprovals).values({ id: ulid(), itemId: item, approverId: users.member!.userId, snapshot: {}, snapshotHash: 'new', itemVersion: 1, createdAt: inHours(-2) });
    };
    // The account is connected, so each one's sending is looked at as well.
    await db.insert(schema.contentChannels).values({ accountId: account, kind: 'telegram', token: 'x', chatId: '-100500', title: 'Solovei UA', botUsername: 'b', connectedAt: inHours(-1) });

    await plant(1, true);
    await plant(2, false);
    expect((await countOf(users.member!.cookie)).toPublish).toBe(1);
    const forTwo = await queriesOf(() => countOf(users.member!.cookie));

    for (let n = 3; n <= 20; n++) await plant(n, n % 2 === 1);
    expect((await countOf(users.member!.cookie)).toPublish).toBe(10);
    const forTwenty = await queriesOf(() => countOf(users.member!.cookie));
    expect(forTwenty).toBe(forTwo);
    await expectBadgeMatchesPage();
  });

  it('counts none of them with the Content module off', async () => {
    await inReview('Waiting');
    await approved('Due', inHours(-1));
    expect(await countOf(users.member!.cookie)).toMatchObject({ review: 1, toPublish: 1 });
    expect((await owner().patch('/settings/workspace', { modules: { content: false } })).status).toBe(200);
    try {
      const off = await countOf(users.member!.cookie);
      expect(off).toMatchObject({ review: 0, toPublish: 0 });
      expect(off.total).toBe(off.waitingOnYou + off.approvals + off.proposals + off.suggestions);
    } finally {
      await owner().patch('/settings/workspace', { modules: { content: true } });
    }
    expect(await countOf(users.member!.cookie)).toMatchObject({ review: 1, toPublish: 1 });
  });
});
