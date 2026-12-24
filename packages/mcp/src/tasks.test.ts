/**
 * The project/task surface an agent plans from: find the project by key, read
 * its vocabulary, list a date window, open a card, and write it back without
 * doubling rows or overwriting somebody's edit.
 *
 * The fake below models the API closely enough for those properties to mean
 * something: it merges customFields by key, refuses a stale `version` with the
 * real error code, and rejects a custom-field filter whose key has no
 * definition – the three server behaviours the tools are built around.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, textToDoc, docToText, type ConfirmPolicy, type ProposedCall } from './server';
import { OrdiClient, OrdiApiError } from './client';

type Row = Record<string, any>;

interface Fake {
  client: OrdiClient;
  gets: string[];
  posts: { path: string; body: any }[];
  patches: { path: string; body: any }[];
  tasks: Row[];
  links: Map<string, Row[]>;
  comments: Map<string, Row[]>;
  fields: Row[];
}

const STATUSES = [
  { id: 'st-idea', name: 'Idea', category: 'backlog', color: '#6b7280', position: 1000, isDefault: true },
  { id: 'st-sched', name: 'Scheduled', category: 'todo', color: '#3b82f6', position: 2000, isDefault: false },
  { id: 'st-pub', name: 'Published', category: 'done', color: '#10b981', position: 3000, isDefault: false },
];
const LABELS = [
  { id: 'lb-li', name: 'LinkedIn', color: '#0a66c2', scope: 'task' },
  { id: 'lb-case', name: 'Case study', color: '#f59e0b', scope: 'task' },
  { id: 'lb-retainer', name: 'retainer', color: '#111111', scope: 'project' },
];
const TYPES = [{ id: 'ty-post', name: 'Post', projectId: null, icon: 'circle', color: '#6b7280' }];
const PROJECT = { id: '01JBFAKEPROJECT00000000001', key: 'CONTENT', name: 'Content', status: 'active' };
const OTHER_PROJECT_ID = '01JBFAKEPROJECT00000000002';
const MILESTONES = [
  { id: 'ms-design', projectId: '01JBFAKEPROJECT00000000001', name: 'Design sign-off', targetDate: '2026-10-15', done: false, position: 1000, taskCount: 3, doneCount: 1 },
  { id: 'ms-launch', projectId: '01JBFAKEPROJECT00000000001', name: 'Launch', targetDate: null, done: false, position: 2000, taskCount: 0, doneCount: 0 },
];
const CYCLES = [
  { id: 'cy-oct', projectId: PROJECT.id, name: 'October', status: 'active', startDate: '2026-10-01', endDate: '2026-10-31', goal: null },
  { id: 'cy-nov', projectId: PROJECT.id, name: 'November', status: 'upcoming', startDate: '2026-11-01', endDate: '2026-11-30', goal: null },
];

/** An in-memory ordi with the parts of the task API these tools touch. */
function fakeOrdi(seed: Partial<{ tasks: Row[]; fields: Row[] }> = {}): Fake {
  const client = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const state: Fake = {
    client,
    gets: [],
    posts: [],
    patches: [],
    tasks: seed.tasks ?? [],
    links: new Map(),
    comments: new Map(),
    fields: seed.fields ?? [{ id: 'f-platform', entityType: 'tasks', key: 'platform', label: 'Platform', type: 'select', options: [{ value: 'linkedin', label: 'LinkedIn' }], required: false, deprecated: false }],
  };

  const withRef = (t: Row) => ({ ...t, ref: `${PROJECT.key}-${t.number}` });
  const notFound = (what: string) => new OrdiApiError(404, 'not_found', `${what} not found`);

  client.get = async <T>(path: string): Promise<T> => {
    state.gets.push(path);
    const [route, query] = path.split('?');
    const qs = new URLSearchParams(query ?? '');
    if (route === '/projects') return { data: [PROJECT] } as T;
    if (route === `/projects/${PROJECT.id}`) return PROJECT as T;
    if (route === `/projects/${PROJECT.id}/task-statuses`) return { data: STATUSES } as T;
    if (route === `/projects/${PROJECT.id}/cycles`) return { data: CYCLES } as T;
    if (route === `/projects/${PROJECT.id}/milestones`) return { data: MILESTONES } as T;
    const cycleGet = /^\/cycles\/([^/]+)$/.exec(route ?? '');
    if (cycleGet) {
      const cycle = CYCLES.find((c) => c.id === cycleGet[1]);
      if (!cycle) throw notFound('Cycle');
      return { cycle, total: 0, done: 0 } as T;
    }
    if (route === '/task-types') return { data: TYPES } as T;
    if (route === '/labels') return { data: LABELS.filter((l) => l.scope === (qs.get('scope') ?? l.scope)) } as T;
    if (route === '/custom-fields') return { data: state.fields } as T;
    if (route === '/users/lookup') return { data: [{ id: 'u1', name: 'Roman' }] } as T;

    if (route === '/tasks') {
      const wantLabels = (qs.get('label') ?? '').split(',').filter(Boolean);
      const cf = JSON.parse(qs.get('cf') ?? '[]') as { field_key: string; op: string; value: any }[];
      for (const f of cf) {
        // The API validates the filter against the custom-field registry.
        if (!state.fields.some((d) => d.key === f.field_key)) {
          throw new OrdiApiError(400, 'validation_error', `Unknown custom field '${f.field_key}'`);
        }
      }
      const data = state.tasks.filter((t) => (
        (!qs.get('projectId') || t.projectId === qs.get('projectId'))
        && (!qs.get('status') || t.statusId === qs.get('status'))
        && (!qs.get('type') || t.typeId === qs.get('type'))
        && (!qs.get('parentId') || t.parentId === qs.get('parentId'))
        && (!qs.get('cycleId') || t.cycleId === qs.get('cycleId'))
        && (!qs.get('milestoneId') || t.milestoneId === qs.get('milestoneId'))
        && (!qs.get('dueFrom') || (t.dueDate ?? '') >= qs.get('dueFrom')!)
        && (!qs.get('dueTo') || (t.dueDate ?? '') <= qs.get('dueTo')!)
        && wantLabels.every((id) => (t.labelIds ?? []).includes(id))
        && cf.every((f) => (f.op === 'in' ? f.value.includes(t.customFields?.[f.field_key]) : t.customFields?.[f.field_key] === f.value))
      )).map(withRef);
      // Pages like the API: newest id first, the cursor naming the first row
      // of the next page.
      const sorted = (data as Row[]).sort((a, b) => String(b.id).localeCompare(String(a.id)));
      const cursor = qs.get('cursor');
      const from = cursor ? sorted.findIndex((t) => t.id === cursor) : 0;
      const limit = Number(qs.get('limit') ?? 50);
      const rest = sorted.slice(Math.max(from, 0));
      return { data: rest.slice(0, limit), nextCursor: rest[limit]?.id ?? null } as T;
    }

    const commentList = /^\/tasks\/([^/]+)\/comments$/.exec(route ?? '');
    if (commentList) {
      if (!state.tasks.some((t) => t.id === commentList[1])) throw notFound('Task');
      // Newest first, paged on the id, as the API does once limit is passed.
      const all = [...(state.comments.get(commentList[1]!) ?? [])].sort((a, b) => String(b.id).localeCompare(String(a.id)));
      const cursor = qs.get('cursor');
      const from = cursor ? all.findIndex((c) => c.id === cursor) : 0;
      const limit = Number(qs.get('limit'));
      const rest = all.slice(Math.max(from, 0));
      return { data: rest.slice(0, limit), nextCursor: rest[limit]?.id ?? null } as T;
    }

    const single = /^\/tasks\/([^/]+)$/.exec(route ?? '');
    if (single) {
      // The API reads a task by id or by ref (any case); writes below take only ids,
      // so a tool that wrote through the ref it was given would miss.
      const named = decodeURIComponent(single[1]!);
      const task = state.tasks.find((t) => t.id === named || withRef(t).ref.toUpperCase() === named.toUpperCase());
      if (!task) throw notFound('Task');
      const include = (qs.get('include') ?? '').split(',');
      const out: Row = withRef(task);
      if (include.includes('labels')) out.labels = (task.labelIds ?? []).map((id: string) => LABELS.find((l) => l.id === id));
      if (include.includes('links')) out.links = state.links.get(task.id) ?? [];
      if (include.includes('comments')) out.comments = state.comments.get(task.id) ?? [];
      if (include.includes('assignees')) out.assignees = (task.assigneeIds ?? []).map((id: string) => ({ userId: id, name: 'Roman' }));
      return out as T;
    }
    throw notFound(`GET ${path}`);
  };

  client.post = async <T>(path: string, body?: any): Promise<T> => {
    state.posts.push({ path, body });
    if (path === '/tasks') {
      const task: Row = {
        id: `t${state.tasks.length + 1}`,
        number: state.tasks.length + 1,
        projectId: body.projectId,
        title: body.title,
        description: body.description ?? null,
        statusId: body.statusId ?? 'st-idea',
        typeId: body.typeId ?? null,
        parentId: body.parentId ?? null,
        cycleId: body.cycleId ?? null,
        milestoneId: body.milestoneId ?? null,
        priority: body.priority ?? 'none',
        dueDate: body.dueDate ?? null,
        startDate: body.startDate ?? null,
        labelIds: body.labelIds ?? [],
        assigneeIds: body.assigneeIds ?? [],
        customFields: body.customFields ?? {},
        version: 1,
        createdAt: '2026-07-01T00:00:00Z',
        updatedAt: '2026-07-01T00:00:00Z',
      };
      state.tasks.push(task);
      return withRef(task) as T;
    }
    if (path === `/projects/${PROJECT.id}/milestones`) {
      return { id: 'ms-new', projectId: PROJECT.id, name: body.name, targetDate: body.targetDate ?? null, done: false, position: 3000 } as T;
    }
    if (path === '/cycles') return { id: 'cy-new' } as T;
    if (/^\/cycles\/[^/]+\/complete$/.test(path)) return { ok: true } as T;
    const link = /^\/tasks\/([^/]+)\/links$/.exec(path);
    if (link) {
      const rows = state.links.get(link[1]!) ?? [];
      rows.push({ id: `l${rows.length + 1}`, url: body.url, title: body.title });
      state.links.set(link[1]!, rows);
      return { id: `l${rows.length}` } as T;
    }
    throw notFound(`POST ${path}`);
  };

  client.patch = async <T>(path: string, body?: any): Promise<T> => {
    state.patches.push({ path, body });
    const ms = /^\/milestones\/([^/]+)$/.exec(path);
    if (ms) {
      const m = MILESTONES.find((x) => x.id === ms[1]);
      if (!m) throw notFound('Milestone');
      return { ...m, ...body } as T;
    }
    const single = /^\/tasks\/([^/]+)$/.exec(path);
    if (!single) throw notFound(`PATCH ${path}`);
    const task = state.tasks.find((t) => t.id === single[1]);
    if (!task) throw notFound('Task');
    if (body.version !== undefined && body.version !== task.version) {
      throw new OrdiApiError(409, 'version_conflict', 'The record was modified by someone else', { id: task.id, version: task.version });
    }
    for (const [k, v] of Object.entries(body)) {
      if (k === 'version') continue;
      if (k === 'customFields') task.customFields = { ...task.customFields, ...(v as Row) };
      else task[k] = v;
    }
    task.version += 1;
    return withRef(task) as T;
  };

  return state;
}

async function connect(api: OrdiClient) {
  const server = buildServer(api);
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const body = (res: any) => JSON.parse(res.content[0].text);
const errorText = (res: any) => res.content[0].text as string;

describe('finding the project and its structure', () => {
  it('exposes the whole planning surface', async () => {
    const client = await connect(fakeOrdi().client);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['get_project_schema', 'list_tasks', 'get_task', 'create_task', 'update_task', 'add_task_link', 'upsert_task']) {
      expect(names).toContain(n);
    }
  });

  it('answers a project key with its statuses, types, task labels and task fields', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    const schema = body(await client.callTool({ name: 'get_project_schema', arguments: { project: 'content' } }));
    expect(schema.project).toEqual({ id: PROJECT.id, key: 'CONTENT', name: 'Content', status: 'active', cyclesEnabled: false });
    expect(schema.statuses.map((s: Row) => s.name)).toEqual(['Idea', 'Scheduled', 'Published']);
    expect(schema.taskTypes).toEqual([{ id: 'ty-post', name: 'Post', scope: 'workspace' }]);
    // Project labels belong to the project picker, not to a task card.
    expect(schema.labels.map((l: Row) => l.name)).toEqual(['LinkedIn', 'Case study']);
    expect(schema.customFields).toEqual([{ key: 'platform', label: 'Platform', type: 'select', options: [{ value: 'linkedin', label: 'LinkedIn' }], required: false }]);
    expect(schema.cycles).toEqual([
      { id: 'cy-oct', name: 'October', status: 'active', startDate: '2026-10-01', endDate: '2026-10-31', goal: null },
      { id: 'cy-nov', name: 'November', status: 'upcoming', startDate: '2026-11-01', endDate: '2026-11-30', goal: null },
    ]);
    expect(schema.milestones).toEqual([
      { id: 'ms-design', name: 'Design sign-off', targetDate: '2026-10-15', done: false, position: 1000, taskCount: 3, doneCount: 1 },
      { id: 'ms-launch', name: 'Launch', targetDate: null, done: false, position: 2000, taskCount: 0, doneCount: 0 },
    ]);
  });

  it('names the keys it can reach when the project is unknown', async () => {
    const client = await connect(fakeOrdi().client);
    const res = await client.callTool({ name: 'get_project_schema', arguments: { project: 'MARKETING' } });
    expect(res.isError).toBe(true);
    expect(errorText(res)).toContain('CONTENT');
  });

  it('list_projects filters by key', async () => {
    const client = await connect(fakeOrdi().client);
    const found = body(await client.callTool({ name: 'list_projects', arguments: { key: 'content' } }));
    expect(found.data.map((p: Row) => p.id)).toEqual([PROJECT.id]);
    const missing = body(await client.callTool({ name: 'list_projects', arguments: { key: 'NOPE' } }));
    expect(missing.data).toEqual([]);
  });
});

describe('listing the calendar', () => {
  const seeded = () => fakeOrdi({ tasks: [
    { id: 't1', number: 1, projectId: PROJECT.id, title: 'Agents in production', statusId: 'st-sched', typeId: 'ty-post', priority: 'none', dueDate: '2026-08-10', labelIds: ['lb-li'], customFields: { platform: 'linkedin' }, version: 1, description: textToDoc('Body') },
    { id: 't2', number: 2, projectId: PROJECT.id, title: 'Case study: Northwind', statusId: 'st-sched', typeId: 'ty-post', priority: 'none', dueDate: '2026-08-03', labelIds: ['lb-li', 'lb-case'], customFields: { platform: 'linkedin' }, version: 1 },
    { id: 't3', number: 3, projectId: PROJECT.id, title: 'Old post', statusId: 'st-pub', typeId: 'ty-post', priority: 'none', dueDate: '2026-07-01', labelIds: [], customFields: { platform: 'x' }, version: 1 },
  ] });

  it('translates names to ids, passes the date window through and answers in calendar order', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'list_tasks', arguments: {
      project: 'CONTENT', status: 'Scheduled', labels: ['LinkedIn'], type: 'Post',
      dueFrom: '2026-08-01', dueTo: '2026-08-31', customFields: { platform: 'linkedin' },
    } }));
    const requested = api.gets.find((g) => g.startsWith('/tasks?'))!;
    expect(requested).toContain('status=st-sched');
    expect(requested).toContain('label=lb-li');
    expect(requested).toContain('type=ty-post');
    expect(requested).toContain('dueFrom=2026-08-01');
    expect(requested).toContain('dueTo=2026-08-31');
    // Sorted by the date they are planned for, not by creation.
    expect(res.data.map((t: Row) => t.ref)).toEqual(['CONTENT-2', 'CONTENT-1']);
    expect(res.data[0]).toMatchObject({ status: 'Scheduled', type: 'Post', labels: ['LinkedIn', 'Case study'], dueDate: '2026-08-03' });
  });

  it('requires every named label to be present', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', labels: ['LinkedIn', 'Case study'] } }));
    expect(res.data.map((t: Row) => t.id)).toEqual(['t2']);
  });

  it('refuses an unknown status by naming the ones that exist', async () => {
    const client = await connect(seeded().client);
    const res = await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', status: 'Ready to post' } });
    expect(res.isError).toBe(true);
    expect(errorText(res)).toContain('Scheduled');
  });
});

describe('opening a card', () => {
  it('returns text, date, status, labels, links, comments and the version to write back with', async () => {
    const api = fakeOrdi({ tasks: [{
      id: 't1', number: 7, projectId: PROJECT.id, title: 'Agents in production',
      description: textToDoc('Hook line.\n\nBody paragraph.'), statusId: 'st-sched', typeId: 'ty-post',
      priority: 'none', dueDate: '2026-08-10', labelIds: ['lb-li'], assigneeIds: ['u1'],
      customFields: { platform: 'linkedin', external_key: 'post-1' }, version: 4,
      createdAt: 'x', updatedAt: 'y',
    }] });
    api.links.set('t1', [{ id: 'l1', url: 'https://news.example/ai', title: 'Trend source' }]);
    api.comments.set('t1', [{ id: 'c1', authorId: 'u1', body: textToDoc('Shorten the hook'), createdAt: 'z', editedAt: null }]);

    const client = await connect(api.client);
    const card = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1' } }));
    expect(card).toMatchObject({
      ref: 'CONTENT-7', title: 'Agents in production', text: 'Hook line.\n\nBody paragraph.',
      dueDate: '2026-08-10', status: 'Scheduled', statusCategory: 'todo', labels: ['LinkedIn'],
      customFields: { platform: 'linkedin', external_key: 'post-1' }, version: 4,
    });
    expect(card.links).toEqual([{ id: 'l1', url: 'https://news.example/ai', title: 'Trend source' }]);
    expect(card.comments).toEqual([{ id: 'c1', authorId: 'u1', author: 'Roman', createdAt: 'z', editedAt: null, text: 'Shorten the hook', reactions: {} }]);
    expect(card.olderCommentsCursor).toBeNull();
    expect(card.next).toBeUndefined();
    expect(card.assignees).toEqual([{ userId: 'u1', name: 'Roman' }]);
  });

  it('assign_task sends the list as given, and agentOnly only when asked', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    await client.callTool({ name: 'assign_task', arguments: { taskId: 't1', assigneeIds: ['u-coder'] } });
    await client.callTool({ name: 'assign_task', arguments: { taskId: 't1', assigneeIds: ['u-coder'], agentOnly: true } });
    expect(api.patches.map((p) => p.body)).toEqual([{ assigneeIds: ['u-coder'] }, { assigneeIds: ['u-coder'], agentOnly: true }]);
  });

  it('assign_task sends whom to add and take off as a change, never as the whole list', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    await client.callTool({ name: 'assign_task', arguments: { taskId: 't1', addAssigneeIds: ['u-olena'] } });
    await client.callTool({ name: 'assign_task', arguments: { taskId: 't1', addAssigneeIds: ['u-olena'], removeAssigneeIds: ['u-marko'] } });
    await client.callTool({ name: 'assign_task', arguments: { taskId: 't1', assigneeIds: [] } });
    expect(api.patches.map((p) => p.body)).toEqual([
      { addAssigneeIds: ['u-olena'] }, { addAssigneeIds: ['u-olena'], removeAssigneeIds: ['u-marko'] }, { assigneeIds: [] },
    ]);
  });

  it('assign_task that names nobody is refused, not sent', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    const res = await client.callTool({ name: 'assign_task', arguments: { taskId: 't1' } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain('One of addAssigneeIds, removeAssigneeIds or assigneeIds is required');
    expect(api.patches).toEqual([]);
  });

  it('returns the latest comments and pages back through a long thread by cursor', async () => {
    const api = fakeOrdi({ tasks: [{ id: 't1', number: 1, projectId: PROJECT.id, title: 'Long thread', statusId: 'st-idea', priority: 'none', labelIds: [], customFields: {}, version: 1 }] });
    const id = (n: number) => `c${String(n).padStart(3, '0')}`;
    api.comments.set('t1', Array.from({ length: 45 }, (_, i) => ({ id: id(i + 1), authorId: 'u1', body: textToDoc(`Comment ${i + 1}`), createdAt: 'z', editedAt: null })));
    const client = await connect(api.client);

    const card = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1' } }));
    // The latest 20, read oldest first like a thread.
    expect(card.comments.map((c: Row) => c.text)).toEqual(Array.from({ length: 20 }, (_, i) => `Comment ${i + 26}`));
    expect(card.olderCommentsCursor).toEqual(expect.any(String));
    expect(card.next).toContain('commentsCursor');
    expect(api.gets.some((g) => g.includes('include=') && g.includes('comments'))).toBe(false);

    const older = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1', commentsCursor: card.olderCommentsCursor } }));
    // Only the comments: the card is not repeated.
    expect(older.title).toBeUndefined();
    expect(older.taskId).toBe('t1');
    expect(older.comments.map((c: Row) => c.text)).toEqual(Array.from({ length: 20 }, (_, i) => `Comment ${i + 6}`));
    expect(older.comments[0]).toMatchObject({ author: 'Roman' });

    const oldest = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1', commentsCursor: older.olderCommentsCursor } }));
    expect(oldest.comments.map((c: Row) => c.text)).toEqual(['Comment 1', 'Comment 2', 'Comment 3', 'Comment 4', 'Comment 5']);
    expect(oldest.olderCommentsCursor).toBeNull();
    expect(oldest.next).toBeUndefined();
  });
});

describe('paging a long list', () => {
  it('list_tasks hands back nextCursor with a hint, and passes a cursor through to the next page', async () => {
    const tasks = Array.from({ length: 5 }, (_, i) => ({
      id: `t${i + 1}`, number: i + 1, projectId: PROJECT.id, title: `Task ${i + 1}`, statusId: 'st-idea', priority: 'none',
      dueDate: `2026-08-0${i + 1}`, labelIds: [], customFields: {}, version: 1,
    }));
    const api = fakeOrdi({ tasks });
    const client = await connect(api.client);

    const first = body(await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', limit: 2 } }));
    expect(first.data.map((t: Row) => t.id)).toEqual(['t4', 't5']);
    expect(first.nextCursor).toBe('t3');
    expect(first.hasMore).toBeUndefined();
    expect(first.next).toContain('cursor');

    const second = body(await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', limit: 2, cursor: first.nextCursor } }));
    expect(api.gets.filter((g) => g.startsWith('/tasks?')).at(-1)).toContain('cursor=t3');
    expect(second.data.map((t: Row) => t.id)).toEqual(['t2', 't3']);

    const last = body(await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', limit: 2, cursor: second.nextCursor } }));
    expect(last.data.map((t: Row) => t.id)).toEqual(['t1']);
    expect(last.nextCursor).toBeNull();
    expect(last.next).toBeUndefined();
  });
});

describe('the result text', () => {
  it('is compact JSON, without indentation', async () => {
    const client = await connect(fakeOrdi().client);
    const res: any = await client.callTool({ name: 'get_project_schema', arguments: { project: 'CONTENT' } });
    const raw = res.content[0].text as string;
    expect(raw).not.toContain('\n');
    expect(raw).toBe(JSON.stringify(JSON.parse(raw)));
  });
});

describe('images embedded in the body', () => {
  const SRC = '/api/v1/files/att1/token123';
  const withImage = () => fakeOrdi({ tasks: [{
    id: 't1', number: 1, projectId: PROJECT.id, title: 'Broken calendar', statusId: 'st-idea',
    priority: 'none', dueDate: null, labelIds: [], customFields: {}, version: 1,
    description: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'The holiday name is cut off:' }] },
      { type: 'image', attrs: { src: SRC, alt: 'screenshot.png' } },
      { type: 'paragraph', content: [{ type: 'text', text: 'Show the full name.' }] },
    ] },
  }] });

  it('get_task shows the image as a fetchable markdown line, in place', async () => {
    const client = await connect(withImage().client);
    const card = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1' } }));
    expect(card.text).toBe(`The holiday name is cut off:\n\n![screenshot.png](http://test${SRC})\n\nShow the full name.`);
  });

  it('a rewrite keeps the image and stores its path root-relative again', async () => {
    const api = withImage();
    const client = await connect(api.client);
    const card = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1' } }));
    await client.callTool({ name: 'update_task', arguments: {
      taskId: 't1', text: card.text.replace('Show the full name.', 'Fixed.'), expectedVersion: 1,
    } });
    const stored = JSON.stringify(api.patches[0]!.body.description);
    expect(stored).toContain(`"src":"${SRC}"`);
    expect(stored).not.toContain('http://test');
    const after = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1' } }));
    expect(after.text).toBe(`The holiday name is cut off:\n\n![screenshot.png](http://test${SRC})\n\nFixed.`);
  });

  it('an upsert re-run over an image body is not mistaken for a hand edit', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    const args = {
      project: 'CONTENT', key: 'bug-1', title: 'Broken calendar', status: 'Idea',
      text: `Cut off:\n\n![screenshot.png](http://test${SRC})`,
    };
    await client.callTool({ name: 'upsert_task', arguments: args });
    expect(JSON.stringify(api.tasks[0]!.description)).toContain(`"src":"${SRC}"`);
    const rerun = await client.callTool({ name: 'upsert_task', arguments: args });
    expect(rerun.isError).toBeFalsy();
    expect(api.tasks).toHaveLength(1);
  });

  it('an image line round-trips through the stored document', () => {
    const text = 'Intro\n\n![shot](/api/v1/files/a/b)\n\nOutro';
    expect(docToText(textToDoc(text))).toBe(text);
  });
});

describe('creating a full card', () => {
  it('writes title, body, date, status, type, labels, custom fields and sources in one call', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'create_task', arguments: {
      projectId: 'CONTENT', title: 'Agents in production',
      text: 'Hook line.\n\nBody paragraph.', status: 'Scheduled', type: 'Post',
      dueDate: '2026-08-10', labels: ['LinkedIn'], customFields: { platform: 'linkedin' },
      links: [{ url: 'https://news.example/ai', title: 'Trend source' }],
    } }));

    const created = api.posts.find((p) => p.path === '/tasks')!.body;
    expect(created).toMatchObject({
      projectId: PROJECT.id, title: 'Agents in production', statusId: 'st-sched', typeId: 'ty-post',
      dueDate: '2026-08-10', labelIds: ['lb-li'], customFields: { platform: 'linkedin' },
      description: textToDoc('Hook line.\n\nBody paragraph.'),
    });
    expect(api.posts.filter((p) => p.path.endsWith('/links'))).toHaveLength(1);
    expect(res).toMatchObject({ action: 'created', links: [{ url: 'https://news.example/ai', added: true }] });
    expect(res.task).toMatchObject({ ref: 'CONTENT-1', status: 'Scheduled', labels: ['LinkedIn'], version: 1 });
  });

  it('body text survives the round trip through the stored document', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    const text = 'Hook line.\n\nBody paragraph.\nSecond line.\n\nClosing.';
    await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'T', text } });
    const card = body(await client.callTool({ name: 'get_task', arguments: { taskId: 't1' } }));
    expect(card.text).toBe(text);
    expect(docToText(textToDoc(text))).toBe(text);
  });

  it('refuses a second task under an externalKey that already exists', async () => {
    const api = fakeOrdi({ tasks: [{
      id: 't1', number: 1, projectId: PROJECT.id, title: 'Already filed', statusId: 'st-idea',
      priority: 'none', dueDate: null, labelIds: [], customFields: { external_key: 'post-1' }, version: 1,
    }] });
    const client = await connect(api.client);
    const res = await client.callTool({ name: 'create_task', arguments: {
      projectId: 'CONTENT', title: 'Already filed', externalKey: 'post-1',
    } });
    expect(res.isError).toBe(true);
    expect(errorText(res)).toContain('CONTENT-1');
    expect(api.posts).toEqual([]);
  });
});

describe('upsert_task under the confirm policy irreversible', () => {
  const args = {
    project: 'CONTENT', key: '2026-08-10-linkedin-agents', title: 'Agents in production',
    text: 'Hook line.\n\nBody paragraph.', status: 'Scheduled', dueDate: '2026-08-10',
  };
  async function serve(api: OrdiClient, options: Parameters<typeof buildServer>[1]) {
    const server = buildServer(api, options);
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  async function confirming(api: OrdiClient) {
    const proposed: ProposedCall[] = [];
    const confirm: ConfirmPolicy = { propose: async (call) => { proposed.push(call); return { proposalId: `p${proposed.length}`, waitingOn: 'Olena' }; } };
    return { client: await serve(api, { confirm }), proposed };
  }

  it('creates at once, and re-runs its own untouched content at once', async () => {
    const api = fakeOrdi();
    const { client, proposed } = await confirming(api.client);
    expect(body(await client.callTool({ name: 'upsert_task', arguments: args })).action).toBe('created');
    expect(body(await client.callTool({ name: 'upsert_task', arguments: { ...args, dueDate: '2026-08-12', text: 'New body.' } })).action).toBe('updated');
    // The key field alone among the custom fields still counts as untouched.
    expect(body(await client.callTool({ name: 'upsert_task', arguments: { ...args, customFields: { external_key: args.key }, force: false } })).action).toBe('updated');
    expect(api.tasks[0]!.dueDate).toBe('2026-08-10');
    expect(proposed).toEqual([]);
  });

  it('waits when it sets anything outside the fingerprint', async () => {
    for (const extra of [
      { assigneeIds: ['u1'] }, { labels: ['LinkedIn'] }, { priority: 'high' }, { milestone: 'Launch' },
      { customFields: { platform: 'linkedin' } }, { links: [{ url: 'https://example.test/post' }] },
    ]) {
      const api = fakeOrdi();
      const { client, proposed } = await confirming(api.client);
      await client.callTool({ name: 'upsert_task', arguments: args });
      const patches = api.patches.length;
      const res = body(await client.callTool({ name: 'upsert_task', arguments: { ...args, ...extra } }));
      expect(res.proposed, JSON.stringify(extra)).toBe(true);
      expect(proposed, JSON.stringify(extra)).toEqual([{ tool: 'upsert_task', arguments: { ...args, ...extra }, target: api.tasks[0]!.id }]);
      expect(api.patches.length, JSON.stringify(extra)).toBe(patches);
    }
  });

  it('forced over a person\'s edit, it is a proposal of the same call and writes nothing; not forced, refused', async () => {
    const api = fakeOrdi();
    const { client, proposed } = await confirming(api.client);
    await client.callTool({ name: 'upsert_task', arguments: args });
    api.tasks[0]!.title = 'Edited by hand';
    api.tasks[0]!.version += 1;
    const patchesBefore = api.patches.length;
    expect((await client.callTool({ name: 'upsert_task', arguments: args })).isError).toBe(true);
    expect(proposed).toEqual([]);
    const res = body(await client.callTool({ name: 'upsert_task', arguments: { ...args, force: true } }));
    expect(res).toMatchObject({ proposed: true, proposalId: 'p1', waitingOn: 'Olena' });
    expect(proposed).toEqual([{ tool: 'upsert_task', arguments: { ...args, force: true }, target: api.tasks[0]!.id }]);
    expect(api.tasks[0]!.title).toBe('Edited by hand');
    expect(api.patches.length).toBe(patchesBefore);
  });

  it('forced on its own untouched content, it still waits', async () => {
    const api = fakeOrdi();
    const { client, proposed } = await confirming(api.client);
    await client.callTool({ name: 'upsert_task', arguments: args });
    expect(body(await client.callTool({ name: 'upsert_task', arguments: { ...args, force: true } })).proposed).toBe(true);
    expect(proposed).toHaveLength(1);
  });

  it('on a task it never fingerprinted (a person set the key), it is a proposal', async () => {
    const api = fakeOrdi({ tasks: [{
      id: 't9', number: 9, projectId: PROJECT.id, title: 'Written by a person', statusId: 'st-idea', priority: 'none',
      labelIds: [], customFields: { external_key: args.key }, version: 3,
    }] });
    const { client, proposed } = await confirming(api.client);
    expect(body(await client.callTool({ name: 'upsert_task', arguments: args })).proposed).toBe(true);
    expect(proposed.map((p) => [p.tool, p.target])).toEqual([['upsert_task', 't9']]);
    expect(api.tasks[0]!.title).toBe('Written by a person');
    expect(api.patches).toEqual([]);
    // ifExists: skip still only reads.
    expect(body(await client.callTool({ name: 'upsert_task', arguments: { ...args, ifExists: 'skip' } })).action).toBe('skipped');
    expect(proposed).toHaveLength(1);
  });

  it('approved, it runs only on the task it was pinned to, in the same lookup', async () => {
    const api = fakeOrdi({ tasks: [{
      id: 't9', number: 9, projectId: PROJECT.id, title: 'Written by a person', statusId: 'st-idea', priority: 'none',
      labelIds: [], customFields: { external_key: args.key }, version: 3,
    }] });
    const elsewhere = await serve(api.client, { pinnedUpsertTarget: 't8' });
    const refused = await elsewhere.callTool({ name: 'upsert_task', arguments: args });
    expect(refused.isError).toBe(true);
    expect(errorText(refused)).toMatch(/key now names a different task/);
    expect(api.patches).toEqual([]);
    const pinned = await serve(api.client, { pinnedUpsertTarget: 't9' });
    expect(body(await pinned.callTool({ name: 'upsert_task', arguments: args })).action).toBe('updated');
    expect(api.tasks[0]!.title).toBe('Agents in production');
  });

  it('without the policy the same calls write, as before', async () => {
    const api = fakeOrdi({ tasks: [{
      id: 't9', number: 9, projectId: PROJECT.id, title: 'Written by a person', statusId: 'st-idea', priority: 'none',
      labelIds: [], customFields: { external_key: args.key }, version: 3,
    }] });
    const client = await connect(api.client);
    expect(body(await client.callTool({ name: 'upsert_task', arguments: args })).action).toBe('updated');
    expect(api.tasks[0]!.title).toBe('Agents in production');
  });
});

describe('create_task with a key', () => {
  const existing = () => fakeOrdi({ tasks: [{
    id: 't9', number: 9, projectId: PROJECT.id, title: 'Existing', statusId: 'st-idea', priority: 'none',
    labelIds: [], customFields: { external_key: 'k-1' }, version: 1,
  }] });

  it('without the policy checks externalKey only, as before', async () => {
    const api = existing();
    const client = await connect(api.client);
    expect((await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'Duplicate', externalKey: 'k-1' } })).isError).toBe(true);
    expect(body(await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'By custom field', customFields: { external_key: 'k-1' } } })).action).toBe('created');
    expect(api.tasks).toHaveLength(2);
  });

  it('under the policy refuses a second task under a key that exists, however the key is set', async () => {
    const api = existing();
    const server = buildServer(api.client, { confirm: { propose: async () => ({ proposalId: 'p1', waitingOn: 'Olena' }) } });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    for (const extra of [{ externalKey: 'k-1' }, { customFields: { external_key: 'k-1' } }]) {
      const res = await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'Duplicate', ...extra } });
      expect(res.isError, JSON.stringify(extra)).toBe(true);
      expect(errorText(res)).toMatch(/already exists: CONTENT-9|already exists/);
    }
    expect(api.tasks).toHaveLength(1);
    expect(body(await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'New', customFields: { external_key: 'k-2' } } })).action).toBe('created');
  });
});

describe('upsert_task is the repeatable write', () => {
  const args = {
    project: 'CONTENT', key: '2026-08-10-linkedin-agents', title: 'Agents in production',
    text: 'Hook line.\n\nBody paragraph.', status: 'Scheduled', dueDate: '2026-08-10',
    labels: ['LinkedIn'], customFields: { platform: 'linkedin' },
  };

  it('creates once and updates the same task on a re-run', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);

    const first = body(await client.callTool({ name: 'upsert_task', arguments: args }));
    expect(first.action).toBe('created');
    expect(api.tasks).toHaveLength(1);
    expect(api.tasks[0]!.customFields.external_key).toBe(args.key);

    const second = body(await client.callTool({ name: 'upsert_task', arguments: { ...args, dueDate: '2026-08-12' } }));
    expect(second.action).toBe('updated');
    expect(api.tasks).toHaveLength(1);
    expect(api.tasks[0]!.dueDate).toBe('2026-08-12');
    expect(api.posts.filter((p) => p.path === '/tasks')).toHaveLength(1);
  });

  it('uses the custom-field filter when the key field is defined, and scans when it is not', async () => {
    const defined = fakeOrdi({ fields: [{ id: 'f-key', entityType: 'tasks', key: 'external_key', label: 'External key', type: 'text', options: [], required: false, deprecated: false }] });
    const client = await connect(defined.client);
    await client.callTool({ name: 'upsert_task', arguments: args });
    expect(defined.gets.some((g) => g.includes('cf=') && g.includes('external_key'))).toBe(true);

    const undefinedField = fakeOrdi();
    const client2 = await connect(undefinedField.client);
    await client2.callTool({ name: 'upsert_task', arguments: args });
    // The filtered read is rejected, the scan answers, and the task is still created once.
    expect(undefinedField.tasks).toHaveLength(1);
  });

  it('refuses to overwrite an edit made in ordi, unless forced', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    await client.callTool({ name: 'upsert_task', arguments: args });

    // Someone rewrites the post and moves it in the app.
    api.tasks[0]!.title = 'Agents in production (edited by hand)';
    api.tasks[0]!.dueDate = '2026-08-17';
    api.tasks[0]!.version += 1;

    const refused = await client.callTool({ name: 'upsert_task', arguments: args });
    expect(refused.isError).toBe(true);
    expect(errorText(refused)).toContain('CONTENT-1');
    expect(api.tasks[0]!.title).toBe('Agents in production (edited by hand)');

    const forced = body(await client.callTool({ name: 'upsert_task', arguments: { ...args, force: true } }));
    expect(forced.action).toBe('updated');
    expect(api.tasks[0]!.title).toBe('Agents in production');
  });

  it('an untouched task is not mistaken for an edited one, however often it is written', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    await client.callTool({ name: 'upsert_task', arguments: args });
    for (let i = 0; i < 3; i++) {
      const res = await client.callTool({ name: 'upsert_task', arguments: args });
      expect(res.isError).toBeFalsy();
    }
    expect(api.tasks).toHaveLength(1);
  });

  it('leaves the task alone with ifExists: skip', async () => {
    const api = fakeOrdi();
    const client = await connect(api.client);
    await client.callTool({ name: 'upsert_task', arguments: args });
    const res = body(await client.callTool({ name: 'upsert_task', arguments: { ...args, title: 'Rewritten', ifExists: 'skip' } }));
    expect(res.action).toBe('skipped');
    expect(api.tasks[0]!.title).toBe('Agents in production');
  });
});

describe('editing a card', () => {
  const seeded = () => fakeOrdi({ tasks: [{
    id: 't1', number: 1, projectId: PROJECT.id, title: 'Agents in production',
    description: textToDoc('Draft'), statusId: 'st-sched', typeId: 'ty-post', priority: 'none',
    dueDate: '2026-08-10', labelIds: ['lb-li'], customFields: { platform: 'linkedin' }, version: 4,
  }] });

  it('moves the date, changes the status and text, and appends the published permalink', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'update_task', arguments: {
      taskId: 't1', text: 'Final copy.', status: 'Published', dueDate: '2026-08-12',
      expectedVersion: 4,
      addLinks: [{ url: 'https://www.linkedin.com/posts/abc' }],
    } }));
    expect(api.patches[0]!.body).toMatchObject({
      description: textToDoc('Final copy.'), statusId: 'st-pub', dueDate: '2026-08-12', version: 4,
    });
    expect(res.task).toMatchObject({ status: 'Published', dueDate: '2026-08-12', version: 5 });
    // A link with no title is named after its host.
    expect(api.links.get('t1')).toEqual([{ id: 'l1', url: 'https://www.linkedin.com/posts/abc', title: 'linkedin.com' }]);
  });

  it('takes the task by its ref and writes through the task\'s id', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'update_task', arguments: {
      taskId: 'content-1', title: 'Renamed by ref', addLinks: [{ url: 'https://example.com/src' }],
    } }));
    expect(api.patches.map((p) => p.path)).toEqual(['/tasks/t1']);
    expect(res.task).toMatchObject({ ref: 'CONTENT-1', title: 'Renamed by ref' });
    expect(api.links.get('t1')).toEqual([{ id: 'l1', url: 'https://example.com/src', title: 'example.com' }]);
    const linked = body(await client.callTool({ name: 'add_task_link', arguments: { taskId: 'CONTENT-1', url: 'https://example.com/pr' } }));
    expect(linked.added).toBe(true);
    expect(api.links.get('t1')).toHaveLength(2);
  });

  it('reports a stale expectedVersion as a conflict a model can recover from', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = await client.callTool({ name: 'update_task', arguments: { taskId: 't1', title: 'x', expectedVersion: 2 } });
    expect(res.isError).toBe(true);
    expect(errorText(res)).toContain('version_conflict');
    expect(errorText(res)).toContain('Current version: 4');
    expect(errorText(res)).toContain('get_task');
  });

  it('locks on the version it just read when none is given', async () => {
    const api = seeded();
    const client = await connect(api.client);
    await client.callTool({ name: 'update_task', arguments: { taskId: 't1', title: 'Renamed' } });
    expect(api.patches[0]!.body.version).toBe(4);
  });

  it('does not attach the same source twice', async () => {
    const api = seeded();
    api.links.set('t1', [{ id: 'l1', url: 'https://news.example/ai', title: 'Trend source' }]);
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'add_task_link', arguments: { taskId: 't1', url: 'https://news.example/ai/' } }));
    expect(res.added).toBe(false);
    expect(api.links.get('t1')).toHaveLength(1);

    const added = body(await client.callTool({ name: 'add_task_link', arguments: { taskId: 't1', url: 'https://www.linkedin.com/posts/abc' } }));
    expect(added.added).toBe(true);
    expect(api.links.get('t1')).toHaveLength(2);
  });

  it('says what is missing instead of writing nothing', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = await client.callTool({ name: 'update_task', arguments: { taskId: 't1' } });
    expect(res.isError).toBe(true);
    expect(api.patches).toEqual([]);
  });

  it('turns a missing task into a message that names the fix', async () => {
    const client = await connect(seeded().client);
    const res = await client.callTool({ name: 'get_task', arguments: { taskId: 'nope' } });
    expect(res.isError).toBe(true);
    expect(errorText(res)).toContain('not_found');
    expect(errorText(res)).toContain('list_tasks');
  });
});

describe('subtasks and cycles', () => {
  const seeded = () => fakeOrdi({ tasks: [
    { id: 't1', number: 1, projectId: PROJECT.id, title: 'Launch campaign', statusId: 'st-idea', priority: 'none', parentId: null, cycleId: null, labelIds: [], customFields: {}, version: 1 },
    { id: 't2', number: 2, projectId: PROJECT.id, title: 'Write the post', statusId: 'st-idea', priority: 'none', parentId: 't1', cycleId: null, labelIds: [], customFields: {}, version: 1 },
    { id: 't3', number: 3, projectId: OTHER_PROJECT_ID, title: 'Elsewhere', statusId: 'st-idea', priority: 'none', parentId: null, cycleId: null, labelIds: [], customFields: {}, version: 1 },
  ] });

  it('creates a subtask straight into a cycle named the way the board shows it', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'create_task', arguments: {
      projectId: 'CONTENT', title: 'Design the banner', parentId: 't1', cycle: 'october',
    } }));
    expect(api.posts.find((p) => p.path === '/tasks')!.body).toMatchObject({ parentId: 't1', cycleId: 'cy-oct' });
    expect(res.task).toMatchObject({ parentId: 't1', cycleId: 'cy-oct' });
  });

  it('moves a task under a parent and into another cycle, and detaches it again with null', async () => {
    const api = seeded();
    const client = await connect(api.client);
    await client.callTool({ name: 'update_task', arguments: { taskId: 't2', cycle: 'cy-nov' } });
    expect(api.patches[0]!.body).toEqual({ cycleId: 'cy-nov', version: 1 });

    const res = body(await client.callTool({ name: 'update_task', arguments: { taskId: 't2', parentId: null, cycle: null } }));
    expect(api.patches[1]!.body).toEqual({ parentId: null, cycleId: null, version: 2 });
    expect(res.task).toMatchObject({ parentId: null, cycleId: null });
  });

  it('refuses a parent from another project, the task itself, or one of its own subtasks', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const foreign = await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'X', parentId: 't3' } });
    expect(foreign.isError).toBe(true);
    expect(errorText(foreign)).toContain('another project');

    const self = await client.callTool({ name: 'update_task', arguments: { taskId: 't1', parentId: 't1' } });
    expect(self.isError).toBe(true);
    expect(errorText(self)).toContain('own parent');

    const loop = await client.callTool({ name: 'update_task', arguments: { taskId: 't1', parentId: 't2' } });
    expect(loop.isError).toBe(true);
    expect(errorText(loop)).toContain('subtask of this task');

    const missing = await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'X', parentId: 'nope' } });
    expect(missing.isError).toBe(true);
    expect(errorText(missing)).toContain('Parent task "nope" not found');

    expect(api.posts).toEqual([]);
    expect(api.patches).toEqual([]);
  });

  it('refuses an unknown cycle by naming the ones that exist', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = await client.callTool({ name: 'update_task', arguments: { taskId: 't2', cycle: 'Sprint 9' } });
    expect(res.isError).toBe(true);
    expect(errorText(res)).toContain('October (active)');
    expect(api.patches).toEqual([]);
  });

  it('lists the subtasks of a task and the tasks of a cycle', async () => {
    const api = seeded();
    api.tasks[0]!.cycleId = 'cy-oct';
    const client = await connect(api.client);
    const children = body(await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', parentId: 't1' } }));
    expect(children.data.map((t: Row) => t.id)).toEqual(['t2']);
    const inCycle = body(await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', cycle: 'October' } }));
    expect(inCycle.data.map((t: Row) => t.id)).toEqual(['t1']);
  });
});

describe('milestones and the plan', () => {
  const seeded = () => fakeOrdi({ tasks: [
    { id: 't1', number: 1, projectId: PROJECT.id, title: 'Homepage mockup', statusId: 'st-idea', priority: 'none', parentId: null, cycleId: null, milestoneId: null, labelIds: [], customFields: {}, version: 1 },
  ] });

  it('files a task under a milestone named the way the plan shows it, and takes it out with null', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'create_task', arguments: { projectId: 'CONTENT', title: 'Pricing page', milestone: 'design sign-off' } }));
    expect(api.posts.find((p) => p.path === '/tasks')!.body).toMatchObject({ milestoneId: 'ms-design' });
    expect(res.task).toMatchObject({ milestoneId: 'ms-design' });

    await client.callTool({ name: 'update_task', arguments: { taskId: 't1', milestone: 'ms-launch' } });
    expect(api.patches[0]!.body).toEqual({ milestoneId: 'ms-launch', version: 1 });
    await client.callTool({ name: 'update_task', arguments: { taskId: 't1', milestone: null } });
    expect(api.patches[1]!.body).toEqual({ milestoneId: null, version: 2 });
  });

  it('refuses an unknown milestone by naming the ones that exist', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const res = await client.callTool({ name: 'update_task', arguments: { taskId: 't1', milestone: 'Beta' } });
    expect(res.isError).toBe(true);
    expect(errorText(res)).toContain('Design sign-off');
    expect(api.patches).toEqual([]);
  });

  it('lists the tasks of a milestone', async () => {
    const api = seeded();
    api.tasks[0]!.milestoneId = 'ms-design';
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'list_tasks', arguments: { project: 'CONTENT', milestone: 'Design sign-off' } }));
    expect(res.data.map((t: Row) => t.id)).toEqual(['t1']);
  });

  it('creates and updates milestones', async () => {
    const api = seeded();
    const client = await connect(api.client);
    const created = body(await client.callTool({ name: 'create_milestone', arguments: { project: 'CONTENT', name: 'Beta', targetDate: '2026-12-01' } }));
    expect(api.posts.at(-1)).toEqual({ path: `/projects/${PROJECT.id}/milestones`, body: { name: 'Beta', targetDate: '2026-12-01' } });
    expect(created.milestone).toMatchObject({ name: 'Beta', targetDate: '2026-12-01', done: false });

    const updated = body(await client.callTool({ name: 'update_milestone', arguments: { milestoneId: 'ms-design', done: true } }));
    expect(api.patches.at(-1)).toEqual({ path: '/milestones/ms-design', body: { done: true } });
    expect(updated.milestone).toMatchObject({ id: 'ms-design', done: true });

    const empty = await client.callTool({ name: 'update_milestone', arguments: { milestoneId: 'ms-design' } });
    expect(empty.isError).toBe(true);
  });

  it('starts a cycle, refuses one where cycles are switched off, and completes one into the next', async () => {
    const api = seeded();
    const client = await connect(api.client);
    await client.callTool({ name: 'create_cycle', arguments: { project: 'CONTENT', name: 'Week 46', startDate: '2026-11-09', endDate: '2026-11-15' } });
    expect(api.posts.at(-1)).toEqual({ path: '/cycles', body: { projectId: PROJECT.id, name: 'Week 46', startDate: '2026-11-09', endDate: '2026-11-15', goal: null } });

    const backwards = await client.callTool({ name: 'create_cycle', arguments: { project: 'CONTENT', name: 'X', startDate: '2026-11-15', endDate: '2026-11-09' } });
    expect(backwards.isError).toBe(true);

    const get = api.client.get.bind(api.client);
    api.client.get = (async (path: string) => (path === `/projects/${PROJECT.id}` ? { ...PROJECT, settings: { cycles: false } } : get(path))) as typeof api.client.get;
    const off = await client.callTool({ name: 'create_cycle', arguments: { project: 'CONTENT', name: 'Y', startDate: '2026-11-09', endDate: '2026-11-15' } });
    expect(off.isError).toBe(true);
    expect(errorText(off)).toContain('switched off');

    const done = body(await client.callTool({ name: 'complete_cycle', arguments: { cycleId: 'cy-oct', nextCycle: 'November' } }));
    expect(api.posts.at(-1)).toEqual({ path: '/cycles/cy-oct/complete', body: { moveTo: 'next_cycle', nextCycleId: 'cy-nov' } });
    expect(done.movedTo).toEqual({ cycleId: 'cy-nov' });
  });
});

describe('creating a project', () => {
  /** The project endpoints create_project touches, layered over the task fake. */
  function withProjects() {
    const api = fakeOrdi();
    const types = [
      { id: 'pt-client', name: 'Client work', isDefault: true, requiresClient: true },
      { id: 'pt-internal', name: 'Internal', isDefault: false, requiresClient: false },
    ];
    const members = [{ projectId: 'p-new', userId: 'u-me', role: 'admin' }];
    const get = api.client.get.bind(api.client);
    api.client.get = (async (path: string) => {
      if (path === '/project-types') return { data: types };
      if (path === '/projects/p-new/members') return { data: members };
      return get(path);
    }) as typeof api.client.get;
    const post = api.client.post.bind(api.client);
    api.client.post = (async (path: string, b?: any) => {
      if (path === '/projects') { api.posts.push({ path, body: b }); return { id: 'p-new', key: b.key }; }
      if (path === '/projects/p-new/members') {
        api.posts.push({ path, body: b });
        if (b.userId === 'u-gone') throw new OrdiApiError(404, 'not_found', 'User not found');
        return { ok: true };
      }
      return post(path, b);
    }) as typeof api.client.post;
    const patch = api.client.patch.bind(api.client);
    api.client.patch = (async (path: string, b?: any) => {
      if (path === '/projects/p-new') { api.patches.push({ path, body: b }); return { id: 'p-new' }; }
      return patch(path, b);
    }) as typeof api.client.patch;
    return api;
  }

  it('creates the project, resolves the type by name, and adds members without demoting the creator', async () => {
    const api = withProjects();
    const client = await connect(api.client);
    const res = body(await client.callTool({ name: 'create_project', arguments: {
      name: 'Website relaunch', key: 'WEB', type: 'internal', leadId: 'u-lead',
      memberIds: ['u-me', 'u-ann', 'u-gone'], summary: 'New site', priority: 'high',
      description: 'Scope\n\nPages and blog',
    } }));

    const create = api.posts.find((p) => p.path === '/projects')!;
    expect(create.body).toMatchObject({ name: 'Website relaunch', key: 'WEB', projectTypeId: 'pt-internal', leadId: 'u-lead' });
    expect(JSON.parse(create.body.description)).toEqual(textToDoc('Scope\n\nPages and blog'));
    expect(api.patches).toContainEqual({ path: '/projects/p-new', body: { summary: 'New site', priority: 'high' } });

    const invited = api.posts.filter((p) => p.path === '/projects/p-new/members').map((p) => p.body.userId);
    expect(invited).toEqual(['u-ann', 'u-gone', 'u-lead']);
    expect(res.project).toMatchObject({ id: 'p-new', key: 'WEB', type: 'Internal' });
    expect(res.members.added).toEqual(['u-ann', 'u-lead']);
    expect(res.members.failed).toEqual([{ userId: 'u-gone', error: expect.stringContaining('User not found') }]);
  });

  it('refuses a client-requiring type without a client, and an unknown type, naming the options', async () => {
    const api = withProjects();
    const client = await connect(api.client);
    const noClient = await client.callTool({ name: 'create_project', arguments: { name: 'Acme site', key: 'ACME' } });
    expect(noClient.isError).toBe(true);
    expect(errorText(noClient)).toContain('requires a client');
    expect(errorText(noClient)).toContain('Internal');

    const unknown = await client.callTool({ name: 'create_project', arguments: { name: 'X', key: 'XX', type: 'Nope' } });
    expect(unknown.isError).toBe(true);
    expect(errorText(unknown)).toContain('Client work, Internal');
    expect(api.posts.some((p) => p.path === '/projects')).toBe(false);
  });
});
