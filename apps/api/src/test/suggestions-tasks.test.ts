/** The task checks (plan 2026-12-24-003, U2): a task stuck in review, and one due tomorrow that nobody began. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { taskDueNotStarted } from '../domains/suggestions/checks/task-due-not-started';
import { taskStuckInReview } from '../domains/suggestions/checks/task-stuck-in-review';
import { SCORE } from '../domains/suggestions/scores';
import { THU, accept, asWritten, cardOf, daysAgo, db, dismiss, found, foundIds, idOf, listOf, listening, pass, project, speak, start, trail, workspace, type Role } from './suggestions-helpers';

const server = listening();
beforeAll(() => server.start());
afterAll(() => server.stop());

const FRI = new Date('2026-12-25T10:00:00Z');
let site: string;
const status = { backlog: '', todo: '', doing: '', review: '', client: '', done: '' };

async function world(over: Parameters<typeof project>[0] = {}, members: Parameters<typeof project>[1] = { sales: 'member', member: 'member' }) {
  for (const t of ['suggestions', 'projects', 'activity_log', 'events']) await db().execute(sql.raw(`delete from ${t}`));
  site = await project({ key: 'WEB', ...over }, members);
  for (const k of Object.keys(status) as (keyof typeof status)[]) status[k] = ulid();
  await db().insert(schema.taskStatuses).values([
    { id: status.backlog, projectId: site, name: 'Backlog', category: 'backlog', position: 1 },
    { id: status.todo, projectId: site, name: 'To do', category: 'todo', position: 2, isDefault: true },
    { id: status.review, projectId: site, name: 'In Review', category: 'in_progress', position: 3 },
    { id: status.doing, projectId: site, name: 'In progress', category: 'in_progress', position: 4 },
    { id: status.client, projectId: site, name: 'Client review', category: 'in_progress', position: 5 },
    { id: status.done, projectId: site, name: 'Done', category: 'done', position: 6 },
  ]);
}

async function task(over: Partial<typeof schema.tasks.$inferInsert> = {}, assignees: Role[] = ['member']): Promise<string> {
  const id = ulid();
  await db().insert(schema.tasks).values({
    id, projectId: site, number: 0, title: 'Banner for the shop', statusId: status.todo, reporterId: idOf('manager'), createdBy: idOf('manager'),
    createdAt: daysAgo(20), updatedAt: daysAgo(20), ...over,
  });
  for (const role of assignees) await db().insert(schema.taskAssignees).values({ taskId: id, userId: idOf(role) });
  return id;
}
const refOf = async (id: string) => `WEB-${(await db().select().from(schema.tasks).where(eq(schema.tasks.id, id)))[0]!.number}`;
const statusOf = async (id: string) => (await db().select().from(schema.tasks).where(eq(schema.tasks.id, id)))[0]!.statusId;
const question = (taskId: string) => db().insert(schema.taskQuestions).values({ id: ulid(), taskId, addresseeId: idOf('owner'), askedBy: idOf('member'), question: 'Which colour?' });
const agentRun = (taskId: string, state = 'running') =>
  db().insert(schema.agentRuns).values({ id: ulid(), agentUserId: idOf('agent'), taskId, projectId: site, trigger: 'assigned', status: state, runtime: 'claude_code' });
const pullRequest = (taskId: string, state: string, at: Date) =>
  db().insert(schema.gitLinks).values({ id: ulid(), taskId, type: 'pr', externalRef: ulid(), title: 'Banner', state, updatedAt: at, createdAt: at });

describe('a task stuck in review', () => {
  beforeEach(async () => { await start(taskStuckInReview); await world(); });

  const inReview = async (since: Date, over: Partial<typeof schema.tasks.$inferInsert> = {}, assignees: Role[] = ['member']): Promise<string> => {
    const id = await task({ statusId: status.review, ...over }, assignees);
    await trail('task', id, 'updated', since, { statusId: { from: status.doing, to: over.statusId ?? status.review } });
    return id;
  };

  it('is found after 3 working days by when it came there, and not before', async () => {
    const id = await inReview(daysAgo(3));
    expect(await foundIds(taskStuckInReview)).toEqual([id]);
    expect(await foundIds(taskStuckInReview, new Date(THU.getTime() - 60_000))).toEqual([]);
    // From Thursday over the weekend: Friday, Monday, Tuesday.
    await asWritten(sql`update activity_log set created_at = ${THU.toISOString()}::timestamptz`);
    expect(await foundIds(taskStuckInReview, new Date('2026-12-28T12:00:00Z'))).toEqual([]);
    expect(await foundIds(taskStuckInReview, new Date('2026-12-29T12:00:00Z'))).toEqual([id]);
  });

  it('counts a move that left only an event (a bulk edit), and with no trace of one the last edit', async () => {
    const id = await task({ statusId: status.review });
    expect(await foundIds(taskStuckInReview)).toEqual([id]);
    await db().insert(schema.events).values({ id: ulid(), type: 'task.status_changed', aggregateType: 'task', aggregateId: id, occurredAt: daysAgo(1) });
    expect(await foundIds(taskStuckInReview)).toEqual([]);
  });

  it('asks the assignee in a comment that names them, with the reporter\'s own words', async () => {
    const id = await inReview(daysAgo(6));
    const card = await cardOf('manager');
    expect(card).toMatchObject({ kind: 'task_stuck_in_review', title: 'In review for 6 days: Banner for the shop', href: `/projects/${site}/tasks/${id}` });
    expect(card.reasons[0]!.text).toBe(`${await refOf(id)} · Acme website · Member · in “In Review” since 18 December`);
    expect(card.actions.map((a) => a.id)).toEqual(['ask']);
    const text = `${card.actions[0]!.fields[0]!.value} Thanks.`;
    expect(text).toMatch(/^@Member, this has been in review since 18 December\./);
    const after = await accept('manager', card, { edits: { text } });
    expect(after.outcome).toMatchObject({ state: 'done', text: `Asked in ${await refOf(id)}.` });
    const [comment] = await db().select().from(schema.comments);
    expect(comment).toMatchObject({ taskId: id, authorId: idOf('manager') });
    expect(JSON.stringify(comment!.body)).toContain(idOf('member'));
    const [mention] = await db().select().from(schema.events).where(eq(schema.events.type, 'comment.mentioned'));
    expect((mention!.payload as any).mentions).toEqual([idOf('member')]);
    expect(await statusOf(id)).toBe(status.review);
  });

  it('with its pull request merged, offers to close it; also when that comes after asking', async () => {
    const id = await inReview(daysAgo(6));
    await dismiss('manager', (await cardOf('manager')).id);
    await pullRequest(id, 'merged', daysAgo(1));
    const card = await cardOf('manager');
    expect(card.title).toBe('Merged but still in review: Banner for the shop');
    const after = await accept('manager', card);
    expect(after.outcome).toMatchObject({ state: 'done', text: `${await refOf(id)} is in “Done” now.` });
    expect(await statusOf(id)).toBe(status.done);
    await pass();
    expect(await listOf('manager')).toEqual([]);
  });

  it('merged today, or with another pull request open, is not finished', async () => {
    const today = await inReview(daysAgo(6));
    await pullRequest(today, 'merged', daysAgo(0.1));
    expect(await found(taskStuckInReview)).toEqual([]);
    await world();
    const two = await inReview(daysAgo(6));
    await pullRequest(two, 'merged', daysAgo(4));
    await pullRequest(two, 'open', daysAgo(4));
    expect((await found(taskStuckInReview)).map((m) => m.facts.way)).toEqual(['ask']);
  });

  it('a pull request merged before this review began says nothing about it', async () => {
    const id = await inReview(daysAgo(6));
    await pullRequest(id, 'merged', daysAgo(8));
    expect((await found(taskStuckInReview)).map((m) => m.facts.way)).toEqual(['ask']);
    await asWritten(sql`update git_links set updated_at = ${daysAgo(5).toISOString()}::timestamptz`);
    expect((await found(taskStuckInReview)).map((m) => m.facts.way)).toEqual(['merged']);
  });

  it('mentions whom the final text still names, among those who can open the task', async () => {
    const id = await inReview(daysAgo(6), {}, ['member', 'sales']);
    let card = await cardOf('manager');
    expect(card.actions[0]!.fields[0]!.value).toMatch(/^@Member @Sales, /);
    await accept('manager', card, { edits: { text: '@Sales, is this done?' } });
    const mentions = async () => (await db().select().from(schema.events).where(eq(schema.events.type, 'comment.mentioned'))).map((e) => (e.payload as any).mentions);
    expect(await mentions()).toEqual([[idOf('sales')]]);
    expect(id).toBeTruthy();
    // One of the two is no longer in the project; then neither is.
    await world({ visibility: 'private' }, { manager: 'admin', member: 'member' });
    await inReview(daysAgo(6), {}, ['member', 'sales']);
    card = await cardOf('manager');
    expect(card.actions[0]!.fields[0]!.value).toMatch(/^@Member, /);
    await db().delete(schema.projectMembers).where(eq(schema.projectMembers.userId, idOf('member')));
    expect((await listOf('manager'))[0]!.actions.map((a) => a.id)).toEqual(['open', 'mark_done']);
  });

  it('with an agent that runs among the assignees it is opened: a comment would set the agent to work', async () => {
    await inReview(daysAgo(6), {}, ['member', 'agent']);
    await db().insert(schema.agentProfiles).values({ userId: idOf('agent') });
    expect((await found(taskStuckInReview))[0]!.facts).toMatchObject({ way: 'look' });
    await db().update(schema.agentProfiles).set({ enabled: false });
    expect((await found(taskStuckInReview))[0]!.facts).toMatchObject({ way: 'ask', assignees: [{ id: idOf('member') }] });
  });

  it('one\'s own task, or an agent\'s, is opened rather than asked about', async () => {
    const id = await inReview(daysAgo(6), {}, ['manager']);
    const card = await cardOf('manager');
    expect(card.actions.map((a) => [a.id, a.href])).toEqual([['open', `/projects/${site}/tasks/${id}`], ['mark_done', null]]);
    await accept('manager', card, { action: 'mark_done' });
    expect(await statusOf(id)).toBe(status.done);
    await world();
    await inReview(daysAgo(6), {}, ['agent']);
    expect((await found(taskStuckInReview))[0]!.facts).toMatchObject({ way: 'look', assignees: [] });
  });

  it('is silent while it moves or waits for something known', async () => {
    const quiet: [string, () => Promise<unknown>][] = [
      ['somebody commented yesterday', async () => db().insert(schema.comments).values({ id: ulid(), taskId: await inReview(daysAgo(9)), authorId: idOf('member'), body: {}, createdAt: daysAgo(1), updatedAt: daysAgo(1) })],
      ['a question is open on it', async () => question(await inReview(daysAgo(6)))],
      ['an agent works on it', async () => agentRun(await inReview(daysAgo(6)))],
      ['the client reviews it', async () => inReview(daysAgo(6), { statusId: status.client })],
      ['it is not in review', async () => inReview(daysAgo(6), { statusId: status.doing })],
      ['nobody uses the column', async () => inReview(daysAgo(61), { createdAt: daysAgo(90), updatedAt: daysAgo(61) })],
      ['it is deleted', async () => inReview(daysAgo(6), { deletedAt: daysAgo(1) })],
      ['the project is on hold', async () => { await world({ status: 'paused' }); await inReview(daysAgo(6)); }],
    ];
    for (const [what, happens] of quiet) {
      await world();
      await happens();
      expect(await found(taskStuckInReview), what).toEqual([]);
    }
  });

  it('closes when it moves on, and is news when it is back', async () => {
    const id = await inReview(daysAgo(6));
    const first = await cardOf('manager');
    await asWritten(sql`update tasks set status_id = ${status.doing} where id = ${id}`);
    expect(await listOf('manager')).toEqual([]);
    expect((await accept('manager', first)).status).toBe('resolved');
    await asWritten(sql`update tasks set status_id = ${status.review} where id = ${id}`);
    await dismiss('manager', (await cardOf('manager')).id);
    await trail('task', id, 'updated', daysAgo(4), { statusId: { from: status.doing, to: status.review } });
    expect(await cardOf('manager')).toBeTruthy();
  });

  it('in a private project it reaches only its people, and never asks somebody about their own task', async () => {
    await world({ visibility: 'private', leadId: idOf('member') }, { member: 'admin' });
    await inReview(daysAgo(6));
    await pass();
    expect(await listOf('manager')).toEqual([]);
    expect(await listOf('member')).toEqual([]);
    await world({ visibility: 'private', leadId: idOf('sales') }, { sales: 'admin', member: 'member' });
    await inReview(daysAgo(6));
    await pass();
    expect(await listOf('manager')).toEqual([]);
    expect(await listOf('sales')).toHaveLength(1);
  });

  it('speaks Ukrainian with the right plurals', async () => {
    await speak('manager', 'uk');
    await inReview(daysAgo(6), { dueDate: '2026-12-22' });
    const card = await cardOf('manager');
    expect(card.title).toBe('На перевірці 6 днів: Banner for the shop');
    expect(card.reasons[0]!.text).toMatch(/у «In Review» з 18 грудня · термін був 22 грудня$/);
    expect(card.actions[0]).toMatchObject({ label: 'Запитати в коментарі', preview: { text: expect.stringContaining('задача на перевірці з 18 грудня') } });
  });
});

describe('a task due tomorrow that nobody began', () => {
  beforeEach(async () => { await start(taskDueNotStarted); await world(); });
  const due = (dueDate = '2026-12-25', over: Partial<typeof schema.tasks.$inferInsert> = {}, assignees?: Role[]) => task({ dueDate, ...over }, assignees);

  it('is found for the next working day only', async () => {
    await due('2026-12-24');
    const id = await due();
    await due('2026-12-28');
    expect(await foundIds(taskDueNotStarted)).toEqual([id]);
    // On a Friday, what the weekend and Monday bring; not Tuesday.
    await world();
    const ids = [await due('2026-12-26'), await due('2026-12-28')];
    await due('2026-12-29');
    expect(await foundIds(taskDueNotStarted, FRI)).toEqual(ids.sort());
    await workspace({ workingDays: [1, 2, 3, 4, 5, 6] });
    expect(await foundIds(taskDueNotStarted, FRI)).toEqual([ids.sort()[0]]);
  });

  it('is not started into a status that waits, and not before its start date', async () => {
    const actions = async () => (await cardOf('member')).actions.map((a) => a.id);
    await due();
    for (const name of ['Blocked', 'Waiting for client', 'QA', 'Очікує', 'Тестування']) {
      await db().update(schema.taskStatuses).set({ name }).where(eq(schema.taskStatuses.id, status.doing));
      expect(await actions(), name).toEqual(['move']);
    }
    await db().update(schema.taskStatuses).set({ name: 'Development' }).where(eq(schema.taskStatuses.id, status.doing));
    expect(await actions()).toEqual(['start', 'move']);
    await asWritten(sql`update tasks set start_date = '2026-12-25'`);
    expect(await found(taskDueNotStarted)).toEqual([]);
    await asWritten(sql`update tasks set start_date = '2026-12-24'`);
    expect(await found(taskDueNotStarted)).toHaveLength(1);
  });

  it('starts it: the first status of work, not the review one', async () => {
    const id = await due('2026-12-25', { priority: 'high' });
    const card = await cardOf('member');
    expect(card).toMatchObject({ kind: 'task_due_not_started', title: 'Due tomorrow, not started: Banner for the shop' });
    expect(card.reasons[0]!.text).toBe(`${await refOf(id)} · Acme website · To do · high priority`);
    expect(card.actions.map((a) => [a.id, a.editFirst])).toEqual([['start', false], ['move', true]]);
    const after = await accept('member', card);
    expect(after.outcome!.text).toBe(`${await refOf(id)} is in “In progress” now.`);
    expect(await statusOf(id)).toBe(status.doing);
    await pass();
    expect(await listOf('member')).toEqual([]);
  });

  it('or moves the deadline, two working days later unless told otherwise', async () => {
    const id = await due();
    const card = await cardOf('member');
    expect(card.actions[1]!.fields).toMatchObject([{ key: 'day', kind: 'date', value: '2026-12-29' }]);
    const after = await accept('member', card, { action: 'move', edits: { day: '2026-12-30' } });
    expect(after.outcome!.text).toBe(`${await refOf(id)} is due 30 December now.`);
    expect((await db().select().from(schema.tasks).where(eq(schema.tasks.id, id)))[0]!.dueDate).toBe('2026-12-30');
  });

  it('is silent for a plan of today, for what is held up, begun or nobody\'s', async () => {
    const quiet: [string, () => Promise<unknown>][] = [
      ['made today', async () => due('2026-12-25', { createdAt: daysAgo(0.1), updatedAt: daysAgo(0.1) })],
      ['dated today', async () => trail('task', await due(), 'updated', daysAgo(0.1), { dueDate: { from: '2026-12-23', to: '2026-12-25' } })],
      ['given to them today', async () => db().insert(schema.events).values({ id: ulid(), type: 'task.assigned', aggregateType: 'task', aggregateId: await due(), occurredAt: daysAgo(0.1) })],
      ['blocked by an unfinished task', async () => db().insert(schema.taskRelations).values({ id: ulid(), taskId: await task(), relatedTaskId: await due(), type: 'blocks' })],
      ['waiting for an answer', async () => question(await due())],
      ['an agent works on it', async () => agentRun(await due('2026-12-25', {}, ['member', 'agent']), 'queued')],
      ['time was logged', async () => db().insert(schema.timeEntries).values({ id: ulid(), taskId: await due(), userId: idOf('member'), projectId: site, startedAt: daysAgo(1), durationSeconds: 600 })],
      ['there is a branch', async () => db().insert(schema.gitLinks).values({ id: ulid(), taskId: await due(), type: 'branch', externalRef: 'web-1' })],
      ['a subtask is on its way', async () => task({ parentId: await due(), statusId: status.doing })],
      ['it is under way', async () => due('2026-12-25', { statusId: status.doing })],
      ['it is done', async () => due('2026-12-25', { statusId: status.done })],
      ['nobody has it', async () => due('2026-12-25', {}, [])],
      ['only an agent has it', async () => due('2026-12-25', {}, ['agent'])],
      ['the project is over', async () => { await world({ status: 'completed' }); await due(); }],
    ];
    for (const [what, happens] of quiet) {
      await world();
      await happens();
      expect(await found(taskDueNotStarted), what).toEqual([]);
    }
  });

  it('once the blocking task is done, it is theirs to start', async () => {
    const id = await due();
    await db().insert(schema.taskRelations).values({ id: ulid(), taskId: await task({ statusId: status.done }), relatedTaskId: id, type: 'blocks' });
    expect(await foundIds(taskDueNotStarted)).toEqual([id]);
  });

  it('closes when it is begun by hand, stays silent once dismissed, and is news with another date', async () => {
    const id = await due();
    const card = await cardOf('member');
    await asWritten(sql`update tasks set status_id = ${status.doing}`);
    expect(await listOf('member')).toEqual([]);
    expect((await accept('member', card)).status).toBe('resolved');
    await asWritten(sql`update tasks set status_id = ${status.todo}`);
    await dismiss('member', (await cardOf('member')).id);
    await pass();
    expect(await listOf('member')).toEqual([]);
    await asWritten(sql`update tasks set due_date = '2026-12-28' where id = ${id}`);
    await pass(FRI);
    expect((await listOf('member', FRI)).map((c) => c.title)).toEqual(['Due 28 December, not started: Banner for the shop']);
  });

  it('in a private project it reaches only somebody on it who may change tasks', async () => {
    await world({ visibility: 'private' }, { sales: 'viewer' });
    await due('2026-12-25', {}, ['member', 'sales']);
    await pass();
    expect([...await listOf('member'), ...await listOf('sales')]).toEqual([]);
    await db().update(schema.projectMembers).set({ role: 'member' });
    await pass();
    expect(await listOf('sales')).toHaveLength(1);
  });

  it('stands above what is merely slow, and speaks Ukrainian', async () => {
    expect(SCORE.taskDueNotStarted(false)).toBeGreaterThan(SCORE.taskStuckInReview(true));
    await speak('member', 'uk');
    await due();
    const card = await cardOf('member');
    expect(card.title).toBe('Термін завтра, а роботу не розпочато: Banner for the shop');
    expect(card.actions.map((a) => a.label)).toEqual(['Почати', 'Перенести термін']);
  });
});
