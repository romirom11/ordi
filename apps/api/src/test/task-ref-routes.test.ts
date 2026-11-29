/**
 * The task routes behind the agent's tools (get_task, comment_on_task,
 * update_task, add_task_link, log_time …) take a task's ref ("ORD-12") as
 * well as its id, the way ask_for_input already did. Under test: reads,
 * includes, comments and writes through a ref land on the task's id; the
 * key matches whatever its case; a ref into a project the caller cannot open
 * answers exactly like one that does not exist; and the agent's brief names
 * the task id it is told to use.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { setupWorkspace, type Workspace } from './agents-helpers';
import { buildTaskBrief } from '../domains/agents/prompt';
import { resolveTaskId } from '../domains/projects/task-ref';
import { buildAccessContext } from '../core/access';
import { loadRolePermissions } from '../core/rbac';
import type { Actor } from '../context';

vi.mock('../lib/s3', () => import('./s3-mock'));

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Workspace;
/** A task in a private project the member is not on. */
let hidden: { id: string; ref: string };

const owner = () => reqAs(users.owner!.cookie);
const member = () => reqAs(users.member!.cookie);

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function newTask(title: string, projectId = ws.projectId): Promise<{ id: string; ref: string }> {
  const res = await owner().post('/tasks', { projectId, title });
  expect(res.status).toBe(201);
  const t = await json(res);
  return { id: t.id, ref: t.ref };
}

/** Status and error of a refused call, the parts a caller sees. */
async function refusal(res: Response | Promise<Response>) {
  const r = await res;
  const body = await r.json() as { error?: unknown };
  return { status: r.status, error: body.error ?? body };
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'REF');
  const type = await json(owner().post('/project-types', { name: 'Closed type', revenueSource: 'none' }));
  const priv = await json(owner().post('/projects', { name: 'Closed', key: 'SHUT', projectTypeId: type.id, visibility: 'private' }));
  hidden = await newTask('Behind closed doors', priv.id);
});

describe('a task named by its ref', () => {
  it('reads the card, with its includes, as the id does', async () => {
    const t = await newTask('Read me by ref');
    await owner().post(`/tasks/${t.id}/comments`, { body: doc('First note') });
    await owner().post(`/tasks/${t.id}/links`, { url: 'https://example.com/source', title: 'Source' });

    const res = await member().get(`/tasks/${t.ref}?include=labels,assignees,links,comments`);
    expect(res.status).toBe(200);
    const card = await json(res);
    expect(card.id).toBe(t.id);
    expect(card.ref).toBe(t.ref);
    // The joins query by the canonical id, not by "REF-n".
    expect(card.comments).toHaveLength(1);
    expect(card.links.map((l: { url: string }) => l.url)).toEqual(['https://example.com/source']);
    expect((await json(member().get(`/tasks/${t.ref}/comments`))).data).toHaveLength(1);
  });

  it('matches the project key whatever its case, as ask_for_input does', async () => {
    const t = await newTask('Lower case');
    const res = await member().get(`/tasks/${t.ref.toLowerCase()}`);
    expect(res.status).toBe(200);
    expect((await json(res)).id).toBe(t.id);
  });

  it('takes a comment on the task itself', async () => {
    const t = await newTask('Comment by ref');
    const res = await member().post(`/tasks/${t.ref}/comments`, { body: doc('Posted through the ref') });
    expect(res.status).toBe(201);
    const [row] = await getDb().db.select().from(schema.comments).where(eq(schema.comments.id, (await json(res)).id));
    expect(row!.taskId).toBe(t.id);
  });

  it('takes an update and a link on the task itself', async () => {
    const t = await newTask('Update by ref');
    const before = await json(owner().get(`/tasks/${t.id}`));
    const res = await member().patch(`/tasks/${t.ref}`, { title: 'Updated by ref', priority: 'high', version: before.version });
    expect(res.status).toBe(200);
    const after = await json(owner().get(`/tasks/${t.id}`));
    expect(after).toMatchObject({ title: 'Updated by ref', priority: 'high' });

    const link = await member().post(`/tasks/${t.ref}/links`, { url: 'https://example.com/pr/1', title: 'PR' });
    expect(link.status).toBe(201);
    const [row] = await getDb().db.select().from(schema.taskLinks).where(eq(schema.taskLinks.id, (await json(link)).id));
    expect(row!.taskId).toBe(t.id);
  });

  it('lists the subtasks of a parent named by its ref', async () => {
    const parent = await newTask('Parent by ref');
    const child = await json(owner().post('/tasks', { projectId: ws.projectId, title: 'Child', parentId: parent.id }));
    const byRef = await json(member().get(`/tasks?parentId=${parent.ref}`));
    expect(byRef.data.map((t: { id: string }) => t.id)).toEqual([child.id]);
    expect((await json(member().get(`/tasks?parentId=${parent.id}`))).data.map((t: { id: string }) => t.id)).toEqual([child.id]);
  });

  it('takes a file attached to it, stored and listed under its id', async () => {
    const t = await newTask('File by ref');
    const fd = new FormData();
    fd.append('file', new File([new Uint8Array([1, 2, 3])], 'notes.txt', { type: 'text/plain' }), 'notes.txt');
    fd.append('entityType', 'task');
    fd.append('entityId', t.ref);
    const res = await member().postForm('/attachments', fd);
    expect(res.status).toBe(201);
    const [row] = await getDb().db.select().from(schema.attachments).where(eq(schema.attachments.id, (await json(res)).id));
    expect(row!.entityId).toBe(t.id);
    const listed = await json(member().get(`/attachments?entityType=task&entityId=${t.ref}`));
    expect(listed.data.map((a: { id: string }) => a.id)).toEqual([row!.id]);
  });

  it('takes time logged against it', async () => {
    const t = await newTask('Time by ref');
    const res = await member().post('/time/entries', { taskId: t.ref, durationSeconds: 600, startedAt: new Date().toISOString() });
    expect(res.status).toBe(201);
    const [row] = await getDb().db.select().from(schema.timeEntries).where(eq(schema.timeEntries.id, (await json(res)).id));
    expect(row!.taskId).toBe(t.id);
  });
});

describe('a ref the caller cannot reach', () => {
  it('answers like a ref that does not exist, on reads and writes alike', async () => {
    const unknown = 'SHUT-9999';
    const calls: [string, (ref: string) => Response | Promise<Response>][] = [
      ['get', (ref) => member().get(`/tasks/${ref}?include=comments`)],
      ['comments', (ref) => member().get(`/tasks/${ref}/comments`)],
      ['comment', (ref) => member().post(`/tasks/${ref}/comments`, { body: doc('Let me in') })],
      ['update', (ref) => member().patch(`/tasks/${ref}`, { title: 'Mine now' })],
      ['link', (ref) => member().post(`/tasks/${ref}/links`, { url: 'https://example.com/x', title: 'X' })],
      ['time', (ref) => member().post('/time/entries', { taskId: ref, durationSeconds: 60, startedAt: new Date().toISOString() })],
    ];
    for (const [name, call] of calls) {
      const seen = await refusal(call(hidden.ref));
      expect(seen.status, name).toBe(404);
      expect(seen, name).toEqual(await refusal(call(unknown)));
    }
    // Listing under a hidden parent, and attaching a file to a hidden task.
    const listUnder = (ref: string) => member().get(`/tasks?parentId=${ref}`);
    const attach = (ref: string) => {
      const fd = new FormData();
      fd.append('file', new File([new Uint8Array([1])], 'x.txt', { type: 'text/plain' }), 'x.txt');
      fd.append('entityType', 'task');
      fd.append('entityId', ref);
      return member().postForm('/attachments', fd);
    };
    for (const [name, call] of [['list', listUnder], ['attach', attach]] as const) {
      const seen = await refusal(call(hidden.ref));
      expect(seen.status, name).toBe(404);
      expect(seen, name).toEqual(await refusal(call(unknown)));
    }
    // Nothing was written to the hidden task.
    const card = await json(owner().get(`/tasks/${hidden.id}?include=comments,links`));
    expect(card.title).toBe('Behind closed doors');
    expect(card.comments).toHaveLength(0);
    expect(card.links).toHaveLength(0);
  });
});

describe('resolving a ref', () => {
  /** The DB round trips resolveTaskId makes for a ref, and how it ends. */
  async function roundTrips(actor: Actor, ref: string): Promise<{ queries: number; outcome: string }> {
    const { sql } = getDb();
    const spy = vi.spyOn(sql, 'unsafe');
    try {
      const outcome = await resolveTaskId(actor, ref).then((id) => `id:${id}`, (e: Error) => `error:${e.message}`);
      return { queries: spy.mock.calls.length, outcome };
    } finally {
      spy.mockRestore();
    }
  }

  it('costs the same queries for a ref that does not exist, one closed to the caller and one they can see', async () => {
    const [row] = await getDb().db.select().from(schema.users).where(eq(schema.users.id, users.member!.userId));
    const actor: Actor = {
      userId: row!.id, actorType: 'user', roleId: row!.roleId, roleName: 'member', email: '', name: '', locale: 'en', timezone: 'UTC',
      readOnly: false, tokenScopes: null, access: await buildAccessContext(row!.id, await loadRolePermissions(row!.roleId), false),
    };
    const visible = await newTask('Seen by the member');
    const unknown = await roundTrips(actor, 'SHUT-9999');
    const closed = await roundTrips(actor, hidden.ref);
    const open = await roundTrips(actor, visible.ref);
    expect(unknown.outcome).toBe('error:Task not found');
    expect(closed.outcome).toBe('error:Task not found');
    expect(open.outcome).toBe(`id:${visible.id}`);
    // One lookup that carries the project's visibility; the decision needs no other.
    expect(unknown.queries).toBe(1);
    expect(closed.queries).toBe(unknown.queries);
    expect(open.queries).toBe(unknown.queries);
  });
});

describe('the agent brief', () => {
  it('names the task id alongside the ref', async () => {
    const t = await newTask('Brief me');
    const brief = await buildTaskBrief({
      taskId: t.id, ref: t.ref, title: 'Brief me', projectKey: 'REF', projectName: 'Project REF',
      completionCategory: 'in_review', completionStatusName: null, branch: null, repoFullName: null,
      agentName: 'Claude', instructions: '', followUpCommentId: null, connectorSlugs: [],
    });
    expect(brief).toContain(`# ${t.ref}: Brief me`);
    expect(brief).toContain(`Task id: ${t.id}`);
  });
});
