/**
 * The task routes behind the agent's tools (get_task, comment_on_task,
 * update_task, add_task_link, log_time …) take a task's ref ("ORD-12") as
 * well as its id, the way ask_for_input already did. Under test: reads,
 * includes, comments and writes through a ref land on the task's id; the
 * key matches whatever its case; a ref into a project the caller cannot open
 * answers exactly like one that does not exist; and the agent's brief names
 * the task id it is told to use.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { setupWorkspace, type Workspace } from './agents-helpers';
import { buildTaskBrief } from '../domains/agents/prompt';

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
    // Nothing was written to the hidden task.
    const card = await json(owner().get(`/tasks/${hidden.id}?include=comments,links`));
    expect(card.title).toBe('Behind closed doors');
    expect(card.comments).toHaveLength(0);
    expect(card.links).toHaveLength(0);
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
