/**
 * A task given to an agent keeps a responsible person (delegation.ts, plan
 * 2026-12-24-003 R25): the human assignee beside the agent. Under test: every
 * way a task reaches an agent, who becomes responsible when nobody was, that
 * people already on the task stay, that a person taken off is not put back,
 * that nobody is told about their own delegation, what My tasks says about the
 * agent's work, and that a dashboard counts the work once.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb, schema, and, eq } from '@ordi/db';
import { ulid } from 'ulid';
import { app, json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { addProjectMember, createAgent, drainOutbox, runsForTask, setupWorkspace, type Workspace } from './agents-helpers';
import { agentActor } from '../domains/agents/run-service';
import { createTask, updateTask } from '../domains/projects/service';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Workspace;
let agent: string;
let other: string;

const owner = () => reqAs(users.owner!.cookie);
const member = () => reqAs(users.member!.cookie);
const id = (key: string) => users[key]!.userId;

function bearer(token: string) {
  const send = (method: string) => (path: string, body: unknown) => app.request(`/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { post: send('POST'), patch: send('PATCH') };
}

async function assigneesOf(taskId: string): Promise<string[]> {
  return (await getDb().db.select({ userId: schema.taskAssignees.userId }).from(schema.taskAssignees)
    .where(eq(schema.taskAssignees.taskId, taskId))).map((r) => r.userId).sort();
}
const sorted = (...ids: string[]) => [...ids].sort();

async function newTask(input: Record<string, unknown> = {}, as = owner()): Promise<string> {
  const res = await as.post('/tasks', { projectId: ws.projectId, title: 'Something to do', ...input });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}
async function assign(taskId: string, assigneeIds: string[], as: { patch: (p: string, b: unknown) => Response | Promise<Response> } = owner(), more: Record<string, unknown> = {}) {
  const res = await as.patch(`/tasks/${taskId}`, { assigneeIds, ...more });
  expect(res.status).toBe(200);
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'RSP');
  agent = (await createAgent(users, { name: 'Coder' })).id;
  other = (await createAgent(users, { name: 'Reviewer' })).id;
  await addProjectMember(users, ws.projectId, agent);
  await addProjectMember(users, ws.projectId, other);
});

describe('a person gives a task to an agent', () => {
  it('stays responsible for a task with nobody on it: on create, edit and bulk edit', async () => {
    expect(await assigneesOf(await newTask({ assigneeIds: [agent] }, member()))).toEqual(sorted(agent, id('member')));

    const edited = await newTask();
    await assign(edited, [agent], member());
    expect(await assigneesOf(edited)).toEqual(sorted(agent, id('member')));

    const free = await newTask();
    const held = await newTask({ assigneeIds: [id('manager')] });
    expect((await member().post('/tasks/bulk', { taskIds: [free, held], assigneeIds: [agent] })).status).toBe(200);
    expect(await assigneesOf(free)).toEqual(sorted(agent, id('member')));
    expect(await assigneesOf(held)).toEqual(sorted(agent, id('manager')));
  });

  it('accepting a request straight to an agent keeps the one who accepted it', async () => {
    const itemId = ulid();
    await getDb().db.insert(schema.intakeItems).values({ id: itemId, projectId: ws.projectId, title: 'Broken link', source: 'form', status: 'pending' } as typeof schema.intakeItems.$inferInsert);
    const res = await member().post(`/intake/${itemId}/accept`, { assigneeIds: [agent] });
    expect(res.status).toBe(201);
    expect(await assigneesOf((await json(res)).taskId)).toEqual(sorted(agent, id('member')));
  });

  it('does not take the task from the people on it, however often the same list is sent', async () => {
    const task = await newTask({ assigneeIds: [id('member'), id('manager')] });
    await assign(task, [agent]);
    await assign(task, [agent]);
    expect(await assigneesOf(task)).toEqual(sorted(agent, id('member'), id('manager')));
  });

  it('naming a person beside the agent is a plain replacement', async () => {
    const task = await newTask({ assigneeIds: [id('member')] });
    await assign(task, [agent, id('manager')]);
    expect(await assigneesOf(task)).toEqual(sorted(agent, id('manager')));
  });

  it('a person taken off with agentOnly is not put back', async () => {
    const task = await newTask({ assigneeIds: [agent] });
    await assign(task, [agent], owner(), { agentOnly: true });
    expect(await assigneesOf(task)).toEqual([agent]);
    // Not by the same list again, not by an unrelated edit, not by another agent taking over.
    await assign(task, [agent]);
    expect((await owner().patch(`/tasks/${task}`, { title: 'Renamed' })).status).toBe(200);
    expect(await assigneesOf(task)).toEqual([agent]);
    await assign(task, [other]);
    expect(await assigneesOf(task)).toEqual([other]);

    expect(await assigneesOf(await newTask({ assigneeIds: [agent], agentOnly: true }))).toEqual([agent]);
    const bulk = await newTask({ assigneeIds: [id('member')] });
    await owner().post('/tasks/bulk', { taskIds: [bulk], assigneeIds: [agent], agentOnly: true });
    expect(await assigneesOf(bulk)).toEqual([agent]);
  });

  it('someone who can no longer open the project stays, and whoever gives it to the agent is added', async () => {
    const type = await json(owner().post('/project-types', { name: 'Private', revenueSource: 'none' }));
    const closed = await json(owner().post('/projects', { name: 'Private', key: 'PRV', projectTypeId: type.id, visibility: 'private' }));
    const former = id('member');
    for (const u of [agent, other, former]) await addProjectMember(users, closed.id, u);
    const tasks: string[] = [];
    for (let i = 0; i < 3; i++) tasks.push(await newTask({ projectId: closed.id, assigneeIds: [former] }));
    const still = await newTask({ projectId: closed.id, assigneeIds: [former] });
    await assign(still, [agent]);
    expect(await assigneesOf(still)).toEqual(sorted(agent, former));

    expect((await owner().del(`/projects/${closed.id}/members/${former}`)).status).toBeLessThan(300);
    const [byAgent, byPicker, byBulk] = tasks as [string, string, string];
    await assign(byAgent, [agent]);
    await assign(byPicker, [former, agent]); // the panel adds the agent to the list it shows
    expect((await owner().post('/tasks/bulk', { taskIds: [byBulk], assigneeIds: [agent] })).status).toBe(200);
    for (const t of [byAgent, byPicker, byBulk]) expect(await assigneesOf(t)).toEqual(sorted(agent, former, id('owner')));

    // Taken off by hand, the giver is not put back.
    await assign(byPicker, [former, agent]);
    expect(await assigneesOf(byPicker)).toEqual(sorted(agent, former));
    await assign(byPicker, [agent]);
    expect(await assigneesOf(byPicker)).toEqual(sorted(agent, former));
  });

  it('leaves tasks without agents as they were', async () => {
    const task = await newTask({ assigneeIds: [id('member')] });
    await assign(task, [id('manager')]);
    expect(await assigneesOf(task)).toEqual([id('manager')]);
    await assign(task, []);
    expect(await assigneesOf(task)).toEqual([]);
    expect(await assigneesOf(await newTask())).toEqual([]);
  });

  it('starts the agent once and tells nobody about their own delegation', async () => {
    await drainOutbox();
    const bell = () => getDb().db.select().from(schema.notifications)
      .where(and(eq(schema.notifications.type, 'task.assigned'), eq(schema.notifications.userId, id('member'))));
    const before = (await bell()).length;
    const mine = await newTask({ assigneeIds: [agent] }, member());
    const kept = await newTask({ assigneeIds: [id('member')] }, member());
    await assign(kept, [agent]);
    await drainOutbox();
    expect(await runsForTask(mine)).toHaveLength(1);
    expect(await runsForTask(kept)).toHaveLength(1);
    expect(await bell()).toHaveLength(before);
    const [ev] = await getDb().db.select().from(schema.events)
      .where(and(eq(schema.events.type, 'task.assigned'), eq(schema.events.aggregateId, mine)));
    expect((ev!.payload as { assigneeIds: string[] }).assigneeIds).toEqual([agent]);
  });
});

describe('an agent gives a task to an agent', () => {
  it('a personal agent: its owner is responsible', async () => {
    await member().post('/my-agent', { name: 'Jarvis' });
    const { token } = await json(member().post('/my-agent/tokens', { client: 'Codex', expiresInDays: 30 }));
    const res = await bearer(token).post('/tasks', { projectId: ws.projectId, title: 'From Jarvis', assigneeIds: [agent] });
    expect(res.status).toBe(201);
    expect(await assigneesOf((await json(res)).id)).toEqual(sorted(agent, id('member')));
  });

  it('a team bot: the person who owns it', async () => {
    const bot = await json(owner().post('/external-agents', { name: 'Builder bot', ownerUserId: id('manager') }));
    await addProjectMember(users, ws.projectId, bot.id);
    const { token } = await json(owner().post(`/external-agents/${bot.id}/tokens`, { expiresInDays: 30 }));
    const task = await newTask();
    await assign(task, [agent], bearer(token));
    expect(await assigneesOf(task)).toEqual(sorted(agent, id('manager')));
  });

  /** The actor of a run's token: the agent, with the run it was minted for. */
  async function inRun(values: Partial<typeof schema.agentRuns.$inferInsert>) {
    const runId = ulid();
    await getDb().db.insert(schema.agentRuns).values({ id: runId, agentUserId: other, trigger: 'assigned', status: 'succeeded', runtime: 'claude_code', ...values });
    return { ...await agentActor(other), runId };
  }

  it('a team automation: its owner, whoever pressed Run now', async () => {
    const automationId = ulid();
    await getDb().db.insert(schema.agentAutomations).values({
      id: automationId, name: 'Triage', ownerId: id('member'), runAs: 'agent', agentUserId: other,
      instruction: 'Hand out new tasks', trigger: { type: 'schedule', schedule: { kind: 'interval', minutes: 60 } }, enabled: false,
    });
    const actor = await inRun({ subject: 'automation', automationId, trigger: 'manual', requestedBy: id('owner') });
    const made = await createTask(actor, { projectId: ws.projectId, title: 'Triaged', assigneeIds: [agent] });
    expect(await assigneesOf(made.id)).toEqual(sorted(agent, id('member')));
  });

  it('a run on a task: who asked for the run, else the reporter of the task it hands over', async () => {
    const task = await newTask({}, member());
    const asked = await inRun({ subject: 'task', taskId: ws.taskId, projectId: ws.projectId, requestedBy: id('manager') });
    await updateTask(asked, task, { assigneeIds: [agent] });
    expect(await assigneesOf(task)).toEqual(sorted(agent, id('manager')));

    const orphan = await newTask({}, member());
    await updateTask(await agentActor(other), orphan, { assigneeIds: [agent] });
    expect(await assigneesOf(orphan)).toEqual(sorted(agent, id('member')));

    // The reporter as the same write leaves them, or nobody when it clears them.
    const passed = await newTask({}, member());
    await updateTask(await agentActor(other), passed, { assigneeIds: [agent], reporterId: id('manager') });
    expect(await assigneesOf(passed)).toEqual(sorted(agent, id('manager')));
    const cleared = await newTask({}, member());
    await updateTask(await agentActor(other), cleared, { assigneeIds: [agent], reporterId: null });
    expect(await assigneesOf(cleared)).toEqual([agent]);
  });

  it('never a person who cannot open the project', async () => {
    const type = await json(owner().post('/project-types', { name: 'Closed', revenueSource: 'none' }));
    const closed = await json(owner().post('/projects', { name: 'Closed', key: 'CLO', projectTypeId: type.id, visibility: 'private' }));
    await addProjectMember(users, closed.id, agent);
    await addProjectMember(users, closed.id, other);
    const actor = await inRun({ subject: 'task', taskId: ws.taskId, projectId: ws.projectId, requestedBy: id('member') });
    const made = await createTask(actor, { projectId: closed.id, title: 'Behind the door', assigneeIds: [agent] });
    expect(await assigneesOf(made.id)).toEqual([agent]);
  });
});

describe('My tasks', () => {
  let task: string;
  const mine = async (as = owner()) => {
    const res = await json(as.get('/me/tasks'));
    return res.later.find((t: { id: string }) => t.id === task);
  };
  const setRun = (values: Partial<typeof schema.agentRuns.$inferInsert>) =>
    getDb().db.insert(schema.agentRuns).values({
      id: ulid(), agentUserId: agent, taskId: task, projectId: ws.projectId, trigger: 'assigned', status: 'running', runtime: 'claude_code', requestedBy: id('owner'), ...values,
    });

  beforeEach(async () => { task = await newTask({ assigneeIds: [other, agent, id('owner')] }); });

  it('lists the task with its agents and what each is doing', async () => {
    expect((await mine()).agents).toEqual([
      { id: agent, name: 'Coder', avatar: null, state: null, waitingOn: null },
      { id: other, name: 'Reviewer', avatar: null, state: null, waitingOn: null },
    ]);
    const at = (s: number) => new Date(Date.now() - s * 1000);
    await setRun({ status: 'failed', createdAt: at(60) });
    expect((await mine()).agents[0]).toMatchObject({ state: 'stopped' });
    await setRun({ status: 'needs_input', createdAt: at(50) });
    expect((await mine()).agents[0]).toMatchObject({ state: 'needs_input', waitingOn: id('owner') });
    await setRun({ status: 'succeeded', createdAt: at(40) });
    expect((await mine()).agents[0]).toMatchObject({ state: 'done', waitingOn: null });
    await setRun({ status: 'running', createdAt: at(30) });
    expect((await mine()).agents[0]).toMatchObject({ state: 'working' });
    expect((await mine()).agents[1]).toMatchObject({ state: null });
  });

  it('an open question or a waiting approval counts as needing the person, over a finished run', async () => {
    await setRun({ status: 'succeeded' });
    await getDb().db.insert(schema.agentProposals).values({
      id: ulid(), agentUserId: agent, taskId: task, subject: 'task', tool: 'send_invoice', arguments: {}, waitingOn: id('owner'), expiresAt: new Date(Date.now() + 86_400_000),
    });
    expect((await mine()).agents[0]).toMatchObject({ state: 'needs_input', waitingOn: id('owner') });
    await getDb().db.insert(schema.taskQuestions).values({ id: ulid(), taskId: task, addresseeId: id('member'), askedBy: agent, question: 'Which colour?' });
    expect((await mine()).agents[0]).toMatchObject({ state: 'needs_input', waitingOn: id('member') });
  });

  it('says nothing of agents on a task without one', async () => {
    task = await newTask({ assigneeIds: [id('owner')] });
    expect((await mine()).agents).toEqual([]);
  });
});

describe('the rest of the workspace', () => {
  it('tells which assignee is an agent on the card', async () => {
    const task = await newTask({ assigneeIds: [agent, id('owner')] });
    const card = await json(owner().get(`/tasks/${task}?include=assignees`));
    expect(Object.fromEntries(card.assignees.map((a: any) => [a.userId, a.actorType]))).toEqual({ [agent]: 'agent', [id('owner')]: 'user' });
  });

  it('a dashboard counts a delegated task and its hours once, for the agent', async () => {
    const type = await json(owner().post('/project-types', { name: 'Counted', revenueSource: 'none' }));
    const project = await json(owner().post('/projects', { name: 'Counted', key: 'CNT', projectTypeId: type.id }));
    await addProjectMember(users, project.id, agent);
    const dash = await json(owner().post('/dashboards', { name: 'Load' }));
    const read = async (config: Record<string, string>) => {
      const w = await json(owner().post(`/dashboards/${dash.id}/widgets`, { widgetType: 'bar', source: 'tasks', config, layout: { x: 0, y: 0, w: 4, h: 3 } }));
      const { data } = await json(owner().get(`/dashboards/${dash.id}/widgets/${w.id}/data`));
      return Object.fromEntries(data.map((r: any) => [r.key, Number(r.value)])) as Record<string, number>;
    };
    const hours = { metric: 'sum_estimate', groupBy: 'assignee' };
    const byPriority = { metric: 'sum_estimate', groupBy: 'priority' };
    const before = [await read(hours), await read(byPriority)];
    await newTask({ projectId: project.id, assigneeIds: [agent, id('manager')], estimate: 8, priority: 'urgent' });
    await newTask({ projectId: project.id, assigneeIds: [id('manager')], estimate: 3, priority: 'urgent' });
    await newTask({ projectId: project.id, assigneeIds: [], estimate: 2, priority: 'urgent' });
    const after = [await read(hours), await read(byPriority)];
    const grew = (i: number, key: string) => (after[i]![key] ?? 0) - (before[i]![key] ?? 0);
    expect(grew(0, agent)).toBe(8);
    expect(grew(0, id('manager'))).toBe(3);
    expect(grew(1, 'urgent')).toBe(13);
  });

  it('open tasks of someone leaving, handed to an agent, stay with whoever hands them over', async () => {
    const type = await json(owner().post('/project-types', { name: 'Leaving', revenueSource: 'none' }));
    const closed = await json(owner().post('/projects', { name: 'Leaving', key: 'LVG', projectTypeId: type.id, visibility: 'private' }));
    for (const u of [agent, id('manager')]) await addProjectMember(users, closed.id, u);
    const leaver = id('manager');
    const alone = await newTask({ assigneeIds: [leaver] });
    const shared = await newTask({ assigneeIds: [leaver, id('member')] });
    // Shared with someone who is not in the private project.
    const closedOne = await newTask({ projectId: closed.id, assigneeIds: [leaver, id('member')] });
    // The agent has this one already, and finished it.
    const finished = await newTask({ assigneeIds: [leaver, agent] });
    await drainOutbox();
    await getDb().db.update(schema.agentRuns).set({ status: 'succeeded' }).where(eq(schema.agentRuns.taskId, finished));
    expect(await runsForTask(finished)).toHaveLength(1);

    const res = await owner().post(`/users/${leaver}/deactivate`, { reassignTo: agent });
    expect(res.status).toBe(200);
    expect(await assigneesOf(alone)).toEqual(sorted(agent, id('owner')));
    expect(await assigneesOf(shared)).toEqual(sorted(agent, id('member')));
    expect(await assigneesOf(closedOne)).toEqual(sorted(agent, id('member'), id('owner')));
    expect(await assigneesOf(finished)).toEqual(sorted(agent, id('owner')));
    await drainOutbox();
    expect(await runsForTask(alone)).toHaveLength(1);
    expect(await runsForTask(finished)).toHaveLength(1);
  });
});
