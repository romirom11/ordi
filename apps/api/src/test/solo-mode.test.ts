/**
 * Solo mode (core/solo.ts): a workspace set up for one person starts without
 * the team parts, tasks nobody was named for are that person's, and the first
 * invitation brings everything back. An existing team is never switched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { ulid } from 'ulid';
import { anon, json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { invalidateModuleCache } from '../core/modules';
import { runRecurringTasks } from '../workers/scheduled';

let owner: ReturnType<typeof reqAs>;
let ownerId = '';
let projectId = '';

const settings = () => json(owner.get('/settings/workspace'));

async function freshSettings() {
  await getDb().db.delete(schema.workspaceSettings);
  invalidateModuleCache();
}

async function setup(workStyle?: 'solo' | 'team') {
  await resetDb();
  await freshSettings();
  const made = await json(anon().post('/setup', {
    workspaceName: 'Studio', name: 'Sol Solo', email: 'sol@test.local', password: 'password123', ...(workStyle ? { workStyle } : {}),
  }));
  ownerId = made.userId;
  owner = reqAs(`ordi_session=${made.sessionToken}`);
}

async function makeProject() {
  const type = await json(owner.post('/project-types', { name: 'Work', revenueSource: 'none' }));
  projectId = (await json(owner.post('/projects', { name: 'Work', key: 'WRK', projectTypeId: type.id }))).id;
}

const roleId = async (key: string) => (await getDb().db.select().from(schema.roles).where(eq(schema.roles.key, key)))[0]!.id;

// workspace_settings survives resetDb(): the next file expects a team's defaults.
afterAll(freshSettings);

describe('first-run setup', () => {
  it('for a team leaves every module on, also when an older client does not say', async () => {
    for (const style of ['team', undefined] as const) {
      await setup(style);
      expect(await settings()).toMatchObject({ soloMode: false, modules: {} });
      expect((await owner.get('/employees')).status).toBe(200);
    }
  });

  it('for one person starts with the work modules and without the team ones', async () => {
    await setup('solo');
    const ws = await settings();
    expect(ws.soloMode).toBe(true);
    expect(ws.modules).toEqual({ people: false, resourcing: false, content: false, dashboards: false });
    expect((await owner.get('/employees')).status).toBe(404);
    for (const path of ['/companies', '/time/entries', '/invoices', '/spaces', '/projects']) {
      expect((await owner.get(path)).status, path).toBe(200);
    }
  });
});

describe('a workspace of one', () => {
  beforeAll(async () => { await setup('solo'); await makeProject(); });

  it('gives a task nobody was named for to the person, over any client', async () => {
    const task = await json(owner.post('/tasks', { projectId, title: 'Write the brief' }));
    const card = await json(owner.get(`/tasks/${task.id}?include=assignees`));
    expect(card.assignees.map((a: any) => a.userId)).toEqual([ownerId]);
    expect((await json(owner.get('/me/tasks'))).later.map((x: any) => x.id)).toContain(task.id);
  });

  it('lists a task with nobody on it among the person\'s own', async () => {
    const task = await json(owner.post('/tasks', { projectId, title: 'Left over' }));
    await getDb().db.delete(schema.taskAssignees).where(eq(schema.taskAssignees.taskId, task.id));
    expect((await json(owner.get('/me/tasks'))).later.map((x: any) => x.id)).toContain(task.id);
  });

  it('does the same for imported and recurring tasks', async () => {
    const { db } = getDb();
    await owner.post('/import/tasks', { csv: 'projectKey,title\nWRK,Imported\n' });
    const templateId = ulid();
    await db.insert(schema.taskTemplates).values({ id: templateId, projectId, name: 'Weekly check', definition: {} });
    await db.insert(schema.recurringTasks).values({ id: ulid(), projectId, templateId, frequency: 'weekly', nextRun: '2026-01-01' });
    await runRecurringTasks();
    const tasks = (await json(owner.get(`/tasks?projectId=${projectId}`))).data as { title: string; assigneeIds: string[] }[];
    for (const title of ['Imported', 'Weekly check']) expect(tasks.find((t) => t.title === title)?.assigneeIds).toEqual([ownerId]);
  });

  it('lists work left on a switched-off agent, which nobody else would pick up', async () => {
    const { db } = getDb();
    const agentId = ulid();
    await db.insert(schema.users).values({ id: agentId, email: 'bot@test.local', name: 'Bot', passwordHash: 'x', actorType: 'agent', roleId: await roleId('agent') });
    const task = await json(owner.post('/tasks', { projectId, title: 'Left behind' }));
    await db.update(schema.taskAssignees).set({ userId: agentId }).where(eq(schema.taskAssignees.taskId, task.id));
    const mine = async () => JSON.stringify(await json(owner.get('/me/tasks')).then((r) => [r.overdue, r.today, r.week, r.later]));
    expect(await mine()).not.toContain('Left behind');
    await db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, agentId));
    expect(await mine()).toContain('Left behind');
  });

  it('brings the team back with the first invitation, and changes no record', async () => {
    // Switched on by hand and off again: the person decided, so it stays off.
    await owner.patch('/settings/workspace', { modules: { resourcing: true } });
    await owner.patch('/settings/workspace', { modules: { resourcing: false } });
    const before = await json(owner.get(`/projects/${projectId}`));

    const res = await owner.post('/users/invite', { email: 'second@test.local', name: 'Second', roleId: await roleId('member') });
    expect(res.status).toBe(201);
    const ws = await settings();
    expect(ws.soloMode).toBe(false);
    expect(ws.modules).toMatchObject({ people: true, resourcing: false, content: false });
    expect((await owner.get('/employees')).status).toBe(200);
    expect(await json(owner.get(`/projects/${projectId}`))).toEqual(before);

    // Now nobody named means nobody.
    const task = await json(owner.post('/tasks', { projectId, title: 'Up for grabs' }));
    expect((await json(owner.get(`/tasks/${task.id}?include=assignees`))).assignees).toEqual([]);
    expect((await json(owner.get('/me/tasks'))).later.map((x: any) => x.id)).not.toContain(task.id);
  });

  it('can be switched back on only once the invitation is gone', async () => {
    expect((await owner.patch('/settings/workspace', { soloMode: true, name: 'Renamed' })).status).toBe(422);
    expect((await settings()).name).toBe('Studio');
    const [invite] = (await json(owner.get('/users/invites'))).data;
    await owner.del(`/users/invites/${invite.id}`);
    expect((await settings()).soloMode).toBe(false);
    expect((await owner.patch('/settings/workspace', { soloMode: true })).status).toBe(200);
    expect(await settings()).toMatchObject({ soloMode: true, modules: { people: false } });
    expect((await owner.patch('/settings/workspace', { soloMode: false })).status).toBe(200);
    expect(await settings()).toMatchObject({ soloMode: false, modules: { people: true } });
  });

  it('stays a team when it shrinks to one, and ends solo mode when a person is let back in', async () => {
    const id = ulid();
    await getDb().db.insert(schema.users).values({ id, email: 'back@test.local', name: 'Back', passwordHash: 'x', roleId: await roleId('member') });
    expect((await owner.patch('/settings/workspace', { soloMode: true })).status).toBe(422);
    await owner.post(`/users/${id}/deactivate`);
    expect((await settings()).soloMode).toBe(false);
    await owner.patch('/settings/workspace', { soloMode: true });
    expect((await settings()).soloMode).toBe(true);
    await owner.post(`/users/${id}/reactivate`);
    expect((await settings()).soloMode).toBe(false);
  });
});

describe('two changes at once', () => {
  it('does not bring solo mode back when a module is switched while someone is invited', async () => {
    const member = await roleId('member');
    for (let i = 0; i < 5; i++) {
      await owner.patch('/settings/workspace', { soloMode: true });
      await Promise.all([
        owner.post('/users/invite', { email: `race${i}@test.local`, name: 'Race', roleId: member }),
        owner.patch('/settings/workspace', { modules: { resourcing: i % 2 === 0 } }),
      ]);
      expect((await settings()).soloMode).toBe(false);
      await getDb().db.delete(schema.invites);
    }
  });
});

describe('access', () => {
  it('needs settings.manage to switch, like every workspace setting', async () => {
    await resetDb();
    await freshSettings();
    const users = await seedRolesAndUsers();
    expect((await reqAs(users.member!.cookie).patch('/settings/workspace', { soloMode: true })).status).toBe(403);
  });
});
