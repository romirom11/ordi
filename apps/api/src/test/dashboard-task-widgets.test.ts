/**
 * Task widgets on a custom dashboard: grouped by status or priority a task
 * counts once, however many people share it; grouped by assignee it shows
 * under each of them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { setupWorkspace } from './agents-helpers';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let dashboardId: string;
const owner = () => reqAs(users.owner!.cookie);

async function widget(config: Record<string, string>): Promise<Record<string, number>> {
  const w = await json(owner().post(`/dashboards/${dashboardId}/widgets`, { widgetType: 'bar', source: 'tasks', config, layout: { x: 0, y: 0, w: 4, h: 3 } }));
  const { data } = await json(owner().get(`/dashboards/${dashboardId}/widgets/${w.id}/data`));
  return Object.fromEntries(data.map((r: { key: string | null; value: unknown }) => [r.key ?? 'nobody', Number(r.value)]));
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  const ws = await setupWorkspace(users, 'WDG'); // with one task of its own: todo, no priority, nobody on it
  dashboardId = (await json(owner().post('/dashboards', { name: 'Load' }))).id;
  const [a, b] = [users.member!.userId, users.manager!.userId];
  for (const [assigneeIds, estimate] of [[[a, b], 8], [[a], 3], [[], 2]] as const) {
    const res = await owner().post('/tasks', { projectId: ws.projectId, title: 'Work', statusId: ws.todoStatusId, priority: 'high', assigneeIds, estimate });
    expect(res.status).toBe(201);
  }
});

describe('a task widget', () => {
  it('grouped by priority or status counts a shared task and its hours once', async () => {
    expect(await widget({ metric: 'count', groupBy: 'priority' })).toEqual({ high: 3, none: 1 });
    expect(await widget({ metric: 'sum_estimate', groupBy: 'priority' })).toEqual({ high: 13, none: 0 });
    expect(await widget({ metric: 'count', groupBy: 'status' })).toEqual({ todo: 4 });
    expect(await widget({ metric: 'sum_estimate', groupBy: 'status' })).toEqual({ todo: 13 });
  });

  it('grouped by assignee shows it under each of them', async () => {
    const [a, b] = [users.member!.userId, users.manager!.userId];
    expect(await widget({ metric: 'count', groupBy: 'assignee' })).toEqual({ [a]: 2, [b]: 1, nobody: 2 });
    expect(await widget({ metric: 'sum_estimate', groupBy: 'assignee' })).toEqual({ [a]: 11, [b]: 8, nobody: 2 });
  });
});
