/**
 * list_my_tasks pages the person's open tasks (ORD-78): a long list came back
 * whole, past the client's inline limit, and the assistant could not read it.
 */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './server';
import { OrdiClient } from './client';
import { MY_TASKS_PAGE, type MeTasks } from './my-tasks';

type Row = Record<string, any>;

const row = (n: number, due: string | null, extra: Row = {}): Row => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, title: `Task ${n}`, due_date: due, priority: 'none',
  number: n, project_id: 'p-web', status_id: 's-todo', version: 3, key: 'WEB', visibility: 'workspace',
  category: 'todo', status_name: 'Todo', status_color: '#64748b', ref: `WEB-${n}`, waiting_on_user_id: null, ...extra,
});

/** 120 open tasks: one overdue, one due today, a week's worth, and the rest later or undated. */
function meTasks(): MeTasks {
  const later = Array.from({ length: 110 }, (_, i) => row(100 + i, i % 10 === 0 ? null : `2027-01-${String((i % 28) + 1).padStart(2, '0')}`));
  return {
    overdue: [row(1, '2026-11-20', { priority: 'high', waiting_on_user_id: 'u-marko' })],
    today: [row(2, '2026-11-28', { key: 'CONTENT', project_id: 'p-content', ref: 'CONTENT-2', category: 'in_progress', status_name: 'In progress' })],
    week: Array.from({ length: 8 }, (_, i) => row(10 + i, `2026-12-0${i + 1}`)),
    later,
    created: [{ ...row(500, '2026-12-01'), has_assignee: false }],
  };
}

async function connect(res: MeTasks) {
  const gets: string[] = [];
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  api.get = async <T>(path: string): Promise<T> => {
    gets.push(path);
    if (path !== '/me/tasks') throw new Error(`unexpected GET ${path}`);
    return res as T;
  };
  const server = buildServer(api);
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  const call = async (args: Row = {}) => {
    const out = await client.callTool({ name: 'list_my_tasks', arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(out.isError ?? false).toBe(false);
    return JSON.parse(out.content[0]!.text) as Row;
  };
  return { call, gets };
}

describe('list_my_tasks', () => {
  it('answers the first page, soonest due first, in the compact shape, with a cursor and a hint', async () => {
    const { call } = await connect(meTasks());
    const first = await call();
    expect(first.scope).toBe('assigned');
    expect(first.total).toBe(120);
    expect(first.data).toHaveLength(MY_TASKS_PAGE);
    expect(first.data[0]).toEqual({
      id: row(1, null).id, ref: 'WEB-1', title: 'Task 1', project: 'WEB', status: 'Todo', statusCategory: 'todo',
      dueDate: '2026-11-20', bucket: 'overdue', priority: 'high', waitingOn: 'u-marko',
    });
    expect(first.data.slice(0, 3).map((t: Row) => t.bucket)).toEqual(['overdue', 'today', 'week']);
    const dates = first.data.map((t: Row) => t.dueDate);
    expect(dates).toEqual([...dates].sort());
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.next).toContain('cursor');
    // A page of 50 stays far below what a client keeps inline.
    expect(JSON.stringify(first).length).toBeLessThan(15_000);
  });

  it('pages on from the cursor to the end, every task once, undated ones last', async () => {
    const { call } = await connect(meTasks());
    const seen: string[] = [];
    let page = await call({ limit: 50 });
    const pages = [page];
    while (page.nextCursor) {
      page = await call({ limit: 50, cursor: page.nextCursor });
      pages.push(page);
    }
    for (const p of pages) seen.push(...p.data.map((t: Row) => t.ref));
    expect(pages.map((p) => p.data.length)).toEqual([50, 50, 20]);
    expect(new Set(seen).size).toBe(120);
    const last = pages.at(-1)!;
    expect(last.nextCursor).toBeNull();
    expect(last.next).toBeUndefined();
    expect(last.data.at(-1).dueDate).toBeNull();
  });

  it('keeps its place when a task on an earlier page is closed in between', async () => {
    const res = meTasks();
    const { call } = await connect(res);
    const first = await call({ limit: 5 });
    res.overdue = [];
    const second = await call({ limit: 5, cursor: first.nextCursor });
    expect(second.data[0].ref).not.toBe(first.data.at(-1).ref);
    const byDue = [...res.today, ...res.week].map((r) => r.ref);
    expect(second.data[0].ref).toBe(byDue[byDue.indexOf(first.data.at(-1).ref) + 1]);
  });

  it('filters by status name or category, project and due window, and counts the matches', async () => {
    const { call } = await connect(meTasks());
    const inProgress = await call({ status: 'in_progress' });
    expect(inProgress.data.map((t: Row) => t.ref)).toEqual(['CONTENT-2']);
    expect((await call({ status: 'in progress' })).total).toBe(1);
    expect((await call({ project: 'content' })).data.map((t: Row) => t.ref)).toEqual(['CONTENT-2']);
    const week = await call({ dueFrom: '2026-11-28', dueTo: '2026-12-04' });
    expect(week.total).toBe(5);
    expect(week.nextCursor).toBeNull();
  });

  it('says which agents do a task the person is only responsible for, and what each is doing', async () => {
    const res = meTasks();
    res.overdue[0]!.agents = [{ id: 'u-coder', name: 'Coder', avatar: 'x.png', state: 'needs_input', waitingOn: 'u-marko' }];
    res.today[0]!.agents = [{ id: 'u-coder', name: 'Coder', avatar: null, state: null, waitingOn: null }];
    const { call } = await connect(res);
    const { data } = await call();
    expect(data[0].agents).toEqual([{ id: 'u-coder', name: 'Coder', state: 'needs_input', waitingOn: 'u-marko' }]);
    expect(data[1].agents).toEqual([{ id: 'u-coder', name: 'Coder', state: null }]);
    expect(data[2]).not.toHaveProperty('agents');
  });

  it('lists what the person filed with scope created', async () => {
    const { call } = await connect(meTasks());
    const created = await call({ scope: 'created' });
    expect(created).toMatchObject({ scope: 'created', total: 1, nextCursor: null });
    expect(created.data[0]).toMatchObject({ ref: 'WEB-500', hasAssignee: false });
    expect(created.data[0].bucket).toBeUndefined();
  });
});
