/**
 * Adding or taking off one assignee or label of a task (addAssigneeIds,
 * removeAssigneeIds, addLabelIds, removeLabelIds). A panel or an agent that
 * sends the whole list drops whoever was added since it read the task; a
 * change is worked out from the task as it is under its lock. Everything a
 * full list is held to holds for a change: who may be assigned, who stays
 * responsible beside an agent (delegation.ts), who is told.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { getDb, schema, eq, and } from '@ordi/db';
import { json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { addProjectMember, createAgent, setupWorkspace, type Workspace } from './agents-helpers';
import { holdPark, parkOn, resetInFlight, start, unpark, waitUntilBlocked } from './race-helpers';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Workspace;
let agent: string;
let guarded: string; // only project admins may assign it

const owner = () => reqAs(users.owner!.cookie);
const id = (key: string) => users[key]!.userId;
const sorted = (...ids: string[]) => [...ids].sort();

async function newTask(assigneeIds: string[] = [], more: Record<string, unknown> = {}) {
  const res = await owner().post('/tasks', { projectId: ws.projectId, title: 'Something to do', assigneeIds, ...more });
  expect(res.status).toBe(201);
  return await json(res) as { id: string; version: number };
}
async function assigneesOf(taskId: string): Promise<string[]> {
  return (await getDb().db.select({ userId: schema.taskAssignees.userId }).from(schema.taskAssignees)
    .where(eq(schema.taskAssignees.taskId, taskId))).map((r) => r.userId).sort();
}
async function labelsOf(taskId: string): Promise<string[]> {
  return (await getDb().db.select({ labelId: schema.taskLabels.labelId }).from(schema.taskLabels)
    .where(eq(schema.taskLabels.taskId, taskId))).map((r) => r.labelId).sort();
}
/** Who each task.assigned event of the task names, in order. */
async function announced(taskId: string): Promise<string[][]> {
  const rows = await getDb().db.select({ payload: schema.events.payload }).from(schema.events)
    .where(and(eq(schema.events.type, 'task.assigned'), eq(schema.events.aggregateId, taskId))).orderBy(schema.events.id);
  return rows.map((r) => (r.payload as { assigneeIds: string[] }).assigneeIds);
}
async function edit(taskId: string, body: Record<string, unknown>, as = owner()) {
  const res = await as.patch(`/tasks/${taskId}`, body);
  expect(res.status, await res.clone().text()).toBe(200);
}
const newLabel = async (name: string, scope = 'task'): Promise<string> => (await json(owner().post('/labels', { name, color: '#6366f1', scope }))).id;

beforeEach(async () => {
  resetInFlight();
  await resetDb();
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'CHG');
  agent = (await createAgent(users, { name: 'Coder' })).id;
  guarded = (await createAgent(users, { name: 'Guarded', assignPolicy: 'project_admins' })).id;
  await addProjectMember(users, ws.projectId, agent);
  await addProjectMember(users, ws.projectId, guarded);
});

describe('a change from a page that has not seen the last one', () => {
  it('keeps the assignee added in between', async () => {
    const task = await newTask([id('owner')]);
    // Both pages read the same task; an assignee edit does not move its version.
    await edit(task.id, { version: task.version, addAssigneeIds: [id('member')] });
    await edit(task.id, { version: task.version, addAssigneeIds: [id('manager')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(id('owner'), id('member'), id('manager')));
    await edit(task.id, { version: task.version, removeAssigneeIds: [id('owner')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(id('member'), id('manager')));
    expect(await announced(task.id)).toEqual([[id('owner')], [id('member')], [id('manager')]]);
  });

  it('keeps the label added in between', async () => {
    const [a, b, c] = [await newLabel('One'), await newLabel('Two'), await newLabel('Three')];
    const task = await newTask([], { labelIds: [a] });
    await edit(task.id, { version: task.version, addLabelIds: [b] });
    await edit(task.id, { version: task.version, addLabelIds: [c, c, a] });
    expect(await labelsOf(task.id)).toEqual(sorted(a, b, c));
    await edit(task.id, { version: task.version, removeLabelIds: [a] });
    await edit(task.id, { version: task.version, addLabelIds: [a], removeLabelIds: [b] });
    expect(await labelsOf(task.id)).toEqual(sorted(a, c));
  });

  it('nothing changes and nobody is told when they are there, or off, already', async () => {
    const task = await newTask([id('member')]);
    await edit(task.id, { addAssigneeIds: [id('member')], removeAssigneeIds: [id('manager')] });
    expect(await assigneesOf(task.id)).toEqual([id('member')]);
    await edit(task.id, { addAssigneeIds: [id('member'), id('manager'), id('manager')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(id('member'), id('manager')));
    expect(await announced(task.id)).toEqual([[id('member')], [id('manager')]]);
  });
});

describe('two changes at once', () => {
  /** Run `second` while `first`, which adds `adds`, holds the task and has not committed. */
  async function whileAdding(taskId: string, adds: string, first: Record<string, unknown>, second: Record<string, unknown>) {
    await parkOn('task_assignees', `NEW.user_id = '${adds}'`);
    const park = await holdPark();
    try {
      const one = start(owner().patch(`/tasks/${taskId}`, first));
      await waitUntilBlocked('advisory', '%insert into "task_assignees"%');
      const two = start(owner().patch(`/tasks/${taskId}`, second));
      await waitUntilBlocked('row', '%"tasks"%for update%');
      await park.release();
      expect([(await one).status, (await two).status]).toEqual([200, 200]);
    } finally {
      await park.release();
      await unpark('task_assignees');
    }
  }

  it('both added people are on the task', async () => {
    const task = await newTask();
    await whileAdding(task.id, id('member'), { addAssigneeIds: [id('member')] }, { addAssigneeIds: [id('manager')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(id('member'), id('manager')));
  });

  it('taking one person off does not lose the one being added', async () => {
    const task = await newTask([id('owner')]);
    await whileAdding(task.id, id('member'), { addAssigneeIds: [id('member')] }, { removeAssigneeIds: [id('owner')] });
    expect(await assigneesOf(task.id)).toEqual([id('member')]);
  });

  it('an agent given a task a person is being added to leaves that person responsible', async () => {
    const task = await newTask();
    await whileAdding(task.id, id('member'), { addAssigneeIds: [id('member')] }, { addAssigneeIds: [agent] });
    expect(await assigneesOf(task.id)).toEqual(sorted(agent, id('member')));
  });

  it('someone else on the task being deactivated meanwhile is no deadlock', async () => {
    const task = await newTask([id('hr')]);
    await parkOn('task_assignees', `NEW.user_id = '${id('member')}'`);
    const park = await holdPark();
    try {
      const add = start(owner().patch(`/tasks/${task.id}`, { addAssigneeIds: [id('member')] }));
      await waitUntilBlocked('advisory', '%insert into "task_assignees"%');
      const leave = start(owner().post(`/users/${id('hr')}/deactivate`));
      await waitUntilBlocked('row', '%"tasks"%for update%');
      await park.release();
      expect([(await add).status, (await leave).status]).toEqual([200, 200]);
      expect(await assigneesOf(task.id)).toEqual([id('member')]);
    } finally {
      await park.release();
      await unpark('task_assignees');
    }
  });
});

describe('what is refused', () => {
  it('a list together with a change to it, and one id both added and taken off', async () => {
    const [a, b] = [await newLabel('One'), await newLabel('Two')];
    const task = await newTask([id('member')], { labelIds: [a] });
    for (const body of [
      { assigneeIds: [id('manager')], addAssigneeIds: [id('owner')] },
      { assigneeIds: [], removeAssigneeIds: [id('member')] },
      { addAssigneeIds: [id('manager')], removeAssigneeIds: [id('manager')] },
      { labelIds: [b], addLabelIds: [b] },
      { labelIds: [], removeLabelIds: [a] },
      { addLabelIds: [b], removeLabelIds: [b] },
    ]) expect((await owner().patch(`/tasks/${task.id}`, { title: 'Changed', ...body })).status, JSON.stringify(body)).toBe(400);
    expect(await assigneesOf(task.id)).toEqual([id('member')]);
    expect(await labelsOf(task.id)).toEqual([a]);
    expect((await json(owner().get(`/tasks/${task.id}`))).title).toBe('Something to do');
  });

  it('someone switched off, an agent the caller may not assign, a label of a project: and nothing is written', async () => {
    const task = await newTask([id('owner')]);
    const label = await newLabel('For projects', 'project');
    await getDb().db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, id('sales')));
    const member = reqAs(users.member!.cookie);
    const statuses: number[] = [];
    for (const [as, change] of [
      [owner(), { addAssigneeIds: [id('manager'), id('sales')] }],
      [member, { addAssigneeIds: [id('manager'), guarded] }],
      [owner(), { addAssigneeIds: [id('manager')], addLabelIds: [label] }],
    ] as const) statuses.push((await as.patch(`/tasks/${task.id}`, { title: 'Changed', ...change })).status);
    expect(statuses).toEqual([400, 403, 422]);
    expect(await assigneesOf(task.id)).toEqual([id('owner')]);
    expect(await labelsOf(task.id)).toEqual([]);
    expect(await announced(task.id)).toEqual([[id('owner')]]);
    expect((await json(owner().get(`/tasks/${task.id}`))).title).toBe('Something to do');
    // The agent's policy is about the caller, not the way the change is sent.
    await edit(task.id, { addAssigneeIds: [guarded] });
    expect(await assigneesOf(task.id)).toEqual(sorted(guarded, id('owner')));
  });

  it('someone switched off who is on the task already stays, and can be taken off', async () => {
    const task = await newTask([id('sales')]);
    await getDb().db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, id('sales')));
    await edit(task.id, { addAssigneeIds: [id('member'), id('sales')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(id('member'), id('sales')));
    await edit(task.id, { removeAssigneeIds: [id('sales')] });
    expect(await assigneesOf(task.id)).toEqual([id('member')]);
  });
});

describe('the responsible person beside an agent', () => {
  it('adding an agent keeps the people; with nobody, whoever added it is responsible', async () => {
    const held = await newTask([id('member'), id('manager')]);
    await edit(held.id, { addAssigneeIds: [agent] });
    expect(await assigneesOf(held.id)).toEqual(sorted(agent, id('member'), id('manager')));

    const free = await newTask();
    await edit(free.id, { addAssigneeIds: [agent] }, reqAs(users.member!.cookie));
    expect(await assigneesOf(free.id)).toEqual(sorted(agent, id('member')));
    expect(await announced(free.id)).toEqual([[agent]]);
  });

  it('adding an agent and a person keeps the person who was there', async () => {
    const task = await newTask([id('member')]);
    await edit(task.id, { addAssigneeIds: [agent, id('manager')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(agent, id('member'), id('manager')));
  });

  it('the last person comes off when asked, and is not put back', async () => {
    const task = await newTask([agent, id('owner')]);
    await edit(task.id, { removeAssigneeIds: [id('owner')] });
    expect(await assigneesOf(task.id)).toEqual([agent]);
    // Not by the same agent added again, not by another one taking over.
    await edit(task.id, { addAssigneeIds: [agent] });
    expect(await assigneesOf(task.id)).toEqual([agent]);
    await edit(task.id, { addAssigneeIds: [guarded], removeAssigneeIds: [agent] });
    expect(await assigneesOf(task.id)).toEqual([guarded]);
  });

  it('whoever hands their task over and comes off it in one step stays off', async () => {
    const mine = await newTask([id('owner')]);
    await edit(mine.id, { addAssigneeIds: [agent], removeAssigneeIds: [id('owner')] });
    expect(await assigneesOf(mine.id)).toEqual([agent]);
  });

  it('whoever comes off is not put back either when somebody took them off a moment before', async () => {
    const task = await newTask();
    await edit(task.id, { addAssigneeIds: [agent], removeAssigneeIds: [id('owner')] });
    expect(await assigneesOf(task.id)).toEqual([agent]);
  });

  it('swapping a person and their agent for another agent makes the giver responsible', async () => {
    const task = await newTask([agent, id('member')]);
    await edit(task.id, { addAssigneeIds: [guarded], removeAssigneeIds: [agent, id('member')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(guarded, id('owner')));
    // Nobody answered for this one before: somebody took the person off, and it stays so.
    const alone = await newTask([agent, id('member')]);
    await edit(alone.id, { removeAssigneeIds: [id('member')] });
    await edit(alone.id, { addAssigneeIds: [guarded], removeAssigneeIds: [agent] });
    expect(await assigneesOf(alone.id)).toEqual([guarded]);
  });

  it('taking the only person off somebody else\'s task to give it to an agent makes the giver responsible', async () => {
    const task = await newTask([id('member')]);
    await edit(task.id, { addAssigneeIds: [agent], removeAssigneeIds: [id('member')] });
    expect(await assigneesOf(task.id)).toEqual(sorted(agent, id('owner')));
  });

  it('taking the agent off leaves the person', async () => {
    const task = await newTask([agent, id('member')]);
    await edit(task.id, { removeAssigneeIds: [agent] });
    expect(await assigneesOf(task.id)).toEqual([id('member')]);
  });
});
