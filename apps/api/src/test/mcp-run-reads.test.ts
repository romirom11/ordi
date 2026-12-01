/**
 * ORD-74: an agent run reads a task, its comments, search results and KB
 * pages through the ordi tools with pasted secrets taken out, as its brief
 * already has them (ORD-57). A person, through the same tools, reads the
 * real text. A run that writes the mark back is refused, so the stored
 * secret survives.
 *
 * Driven like mcp-content-loop.test.ts: the real tool catalog over an
 * in-memory MCP transport, the HTTP hop replaced by the test app, each
 * client authenticated by its own bearer token.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '@ordi/mcp/server';
import { OrdiClient, OrdiApiError } from '@ordi/mcp/client';
import { getDb, schema, eq } from '@ordi/db';
import { docToText, textToDoc } from '@ordi/shared';
import { ulid } from 'ulid';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addProjectMember } from './agents-helpers';
import { generateToken, sha256 } from '../lib/crypto';
import { loadRolePermissions } from '../core/rbac';
import { PASTED_SECRET_MARKER as MARK } from '../domains/agents/pasted-secrets';

// Fake values with a real key's shape, put together at runtime so secret
// scanners do not take the source for a leak.
const KEY = ['sk-ant-', 'api03-FAKEFAKEFAKEFAKE0000000000000000-FAKE'].join('');
const PASSWORD = ['Fake', '-Pass-', '7781xq'].join('');

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let run: Client;
let person: Client;
let taskRef = '';
let taskId = '';
let pageId = '';
let projectId = '';
let policyTaskRef = '';
let publicationId = '';

/** An OrdiClient that speaks to the test app with a bearer token. */
function clientFor(token: string): OrdiClient {
  const client = new OrdiClient({ baseUrl: 'http://test', token });
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await app.request(`/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const error = data?.error ?? {};
      throw new OrdiApiError(res.status, error.code ?? 'http_error', error.message ?? `HTTP ${res.status}`, error.details);
    }
    return data;
  };
  client.get = (path) => call('GET', path);
  client.post = (path, body) => call('POST', path, body);
  client.patch = (path, body) => call('PATCH', path, body);
  return client;
}

async function connect(token: string): Promise<Client> {
  const server = buildServer(clientFor(token));
  const client = new Client({ name: 'test-agent', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

/** A token of the owner's, minted the way startRun and the settings page mint theirs. */
async function tokenFor(purpose: 'run' | 'personal'): Promise<string> {
  const raw = `ordi_${generateToken(24)}`;
  const { db } = getDb();
  const [owner] = await db.select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, users.owner!.userId));
  const scopes = [...(await loadRolePermissions(owner!.roleId))];
  await db.insert(schema.apiTokens).values({
    id: ulid(), userId: users.owner!.userId, name: `${purpose} token`, hash: sha256(raw), prefix: raw.slice(0, 12),
    scopes, readOnly: false, purpose, confirmPolicy: 'none',
  });
  return raw;
}

const out = (res: any) => {
  expect(res.isError, res.content?.[0]?.text).toBeFalsy();
  return JSON.parse(res.content[0].text);
};
const failure = (res: any) => {
  expect(res.isError).toBe(true);
  return res.content[0].text as string;
};

/** The task's whole thread through get_task and its older pages, oldest first. */
async function allComments(mcp: Client): Promise<string[]> {
  let page = out(await mcp.callTool({ name: 'get_task', arguments: { taskId: taskRef } }));
  const texts: string[] = page.comments.map((c: any) => c.text);
  while (page.olderCommentsCursor) {
    page = out(await mcp.callTool({ name: 'get_task', arguments: { taskId: taskRef, commentsCursor: page.olderCommentsCursor } }));
    texts.unshift(...page.comments.map((c: any) => c.text));
  }
  return texts;
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  const owner = reqAs(users.owner!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }));
  const project = await json(owner.post('/projects', { name: 'Client site', key: 'SITE', projectTypeId: type.id }));
  // The value set apart in a code mark, as the editor does when it is pasted between backticks.
  const task = await json(owner.post('/tasks', {
    projectId: project.id,
    title: `Import the leads with ${KEY}`,
    description: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Staging login is admin, password: ' }, { type: 'text', text: PASSWORD, marks: [{ type: 'code' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Then import the leads.' }] },
    ] },
  }));
  taskId = task.id;
  taskRef = task.ref ?? task.id;
  projectId = project.id;
  await addProjectMember(users, projectId, users.member!.userId);
  await owner.post(`/tasks/${taskId}/comments`, { body: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: `Here is the key: ${KEY} – use it for the import.` }] },
  ] } });
  // A full page of replies after it, so the key is read from get_task's older page.
  for (let i = 0; i < 20; i++) {
    await owner.post(`/tasks/${taskId}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Reply ${i}` }] }] } });
  }
  // The label on one line and the value on the next: a hard break between them.
  await owner.post(`/tasks/${taskId}/comments`, { body: textToDoc(`Staging login\npassword:\n${PASSWORD}`) });
  // A password policy is not a password: it reads and writes back as it is.
  policyTaskRef = (await json(owner.post('/tasks', {
    projectId: project.id, title: 'Harden the sign-in',
    description: textToDoc('Password policy: 12-character minimum\nSessions end after 30 minutes.'),
  }))).ref;
  const space = await json(owner.post('/spaces', { name: 'Handbook', visibility: 'workspace' }));
  pageId = (await json(owner.post('/pages', {
    spaceId: space.id, title: `Staging access ${KEY}`,
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `export ANTHROPIC_API_KEY="${KEY}"` }] }] },
  }))).id;

  // A publication in the content plan, a key pasted into a comment on it.
  const brand = await json(owner.post('/content/brands', { projectId, name: 'Client', language: 'en' }));
  const account = await json(owner.post(`/content/brands/${brand.id}/accounts`, { networkId: 'cnet_x', handle: '@client' }));
  publicationId = (await json(owner.post('/content/items', { accountId: account.id, parts: [{ body: 'Launch day.' }] }))).id;
  await json(owner.post(`/content/items/${publicationId}/comments`, { body: `Post it from the client's account, the key is ${KEY}` }));
  await json(owner.post(`/content/items/${publicationId}/comments`, { body: 'And mention the launch time.' }));

  run = await connect(await tokenFor('run'));
  person = await connect(await tokenFor('personal'));
});

describe('an agent run reads', () => {
  it('a comment with a pasted key, the key taken out', async () => {
    const comments = await allComments(run);
    expect(JSON.stringify(comments)).not.toContain(KEY);
    expect(comments[0]).toBe(`Here is the key: ${MARK} – use it for the import.`);
    expect(comments).toHaveLength(22);
  });

  it('a label and its value on separate lines, the value taken out', async () => {
    const comments = await allComments(run);
    expect(comments[21]).toBe(`Staging login\npassword:\n${MARK}`);
    expect((await allComments(person))[21]).toBe(`Staging login\npassword:\n${PASSWORD}`);
  });

  it('list_tasks and list_my_tasks with the titles redacted', async () => {
    const listed = out(await run.callTool({ name: 'list_tasks', arguments: { project: 'SITE' } }));
    expect(listed.data.find((t: any) => t.id === taskId).title).toBe(`Import the leads with ${MARK}`);
    expect(JSON.stringify(listed)).not.toContain(KEY);
    // The person filed the task and holds it unassigned: list_my_tasks lists it under scope created.
    const mine = out(await run.callTool({ name: 'list_my_tasks', arguments: { scope: 'created' } }));
    expect(mine.data.map((t: any) => t.id)).toContain(taskId);
    expect(JSON.stringify(mine)).toContain(MARK);
    expect(JSON.stringify(mine)).not.toContain(KEY);
    // A person's list keeps the title.
    const theirs = out(await person.callTool({ name: 'list_tasks', arguments: { project: 'SITE' } }));
    expect(theirs.data.find((t: any) => t.id === taskId).title).toContain(KEY);
  });

  it('update_task_status answering with the stored task, redacted', async () => {
    const schemaOf = out(await run.callTool({ name: 'get_project_schema', arguments: { project: 'SITE' } }));
    const todo = schemaOf.statuses.find((s: any) => s.name === 'Todo').id;
    const res = out(await run.callTool({ name: 'update_task_status', arguments: { taskId: taskRef, statusId: todo } }));
    expect(res.statusId).toBe(todo);
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(JSON.stringify(res)).not.toContain(PASSWORD);
  });

  it('list_kb_pages with the titles redacted', async () => {
    const page = out(await run.callTool({ name: 'get_kb_page', arguments: { pageId } }));
    const pages = out(await run.callTool({ name: 'list_kb_pages', arguments: { spaceId: page.spaceId } }));
    expect(pages.data.find((p: any) => p.id === pageId).title).toBe(`Staging access ${MARK}`);
  });

  it('the title and the description, a value in a code mark included', async () => {
    const task = out(await run.callTool({ name: 'get_task', arguments: { taskId: taskRef } }));
    expect(task.title).toBe(`Import the leads with ${MARK}`);
    expect(task.text).not.toContain(PASSWORD);
    expect(task.text).toContain(`password: ${MARK}`);
    expect(task.text).toContain('Then import the leads.');
  });

  it('search results and KB pages the same way', async () => {
    const hits = out(await run.callTool({ name: 'search', arguments: { query: 'Import the leads' } }));
    const hit = hits.data.find((h: any) => h.kind === 'task');
    expect(hit.title).toContain(MARK);
    expect(JSON.stringify(hits)).not.toContain(KEY);

    const kb = out(await run.callTool({ name: 'get_kb_page', arguments: { pageId } }));
    expect(kb.text).toBe(`export ANTHROPIC_API_KEY="${MARK}"`);
  });
});

describe('a publication\'s comments', () => {
  it('reach a run through get_content, the key taken out', async () => {
    const card = out(await run.callTool({ name: 'get_content', arguments: { id: publicationId } }));
    expect(card.comments.map((c: any) => c.text)).toEqual([
      `Post it from the client's account, the key is ${MARK}`,
      'And mention the launch time.',
    ]);
    expect(JSON.stringify(card)).not.toContain(KEY);
  });

  it('reach a person with the real text and its author', async () => {
    const card = out(await person.callTool({ name: 'get_content', arguments: { id: publicationId } }));
    expect(card.comments[0]).toMatchObject({ kind: 'comment', text: `Post it from the client's account, the key is ${KEY}` });
    expect(card.comments[0].author).toBeTruthy();
  });
});

describe('a person reads', () => {
  it('the same comment, task and page with the real text', async () => {
    expect((await allComments(person))[0]).toBe(`Here is the key: ${KEY} – use it for the import.`);
    const task = out(await person.callTool({ name: 'get_task', arguments: { taskId: taskRef } }));
    expect(task.title).toContain(KEY);
    expect(task.text).toContain(PASSWORD);
    const kb = out(await person.callTool({ name: 'get_kb_page', arguments: { pageId } }));
    expect(kb.text).toContain(KEY);
  });
});

describe('list_answered', () => {
  it('gives a run the answering comment with the pasted key taken out', async () => {
    out(await run.callTool({ name: 'ask_for_input', arguments: { task: taskRef, question: 'Which key do I import with?', addressee: users.member!.userId } }));
    const member = reqAs(users.member!.cookie);
    const answer = await member.post(`/tasks/${taskId}/comments`, { body: textToDoc(`Use this one: ${KEY}`) });
    expect(answer.status).toBe(201);
    const answered = out(await run.callTool({ name: 'list_answered', arguments: {} }));
    const mine = answered.data.find((q: any) => q.taskId === taskId);
    expect(mine.answer.text).toBe(`Use this one: ${MARK}`);
    expect(JSON.stringify(answered)).not.toContain(KEY);
  });
});

describe('a run writing back what it read', () => {
  it('is refused, and the stored secret stays', async () => {
    const task = out(await run.callTool({ name: 'get_task', arguments: { taskId: taskRef } }));
    const refusedTask = failure(await run.callTool({ name: 'update_task', arguments: {
      taskId: taskRef, text: `${task.text}\n\nDone: imported.`, expectedVersion: task.version,
    } }));
    expect(refusedTask).toContain('nothing was saved');

    const kb = out(await run.callTool({ name: 'get_kb_page', arguments: { pageId } }));
    expect(failure(await run.callTool({ name: 'update_kb_page', arguments: { pageId, text: `${kb.text}\nRotated monthly.` } })))
      .toContain('nothing was saved');

    const owner = reqAs(users.owner!.cookie);
    const stored = await json(owner.get(`/tasks/${taskId}`));
    expect(docToText(stored.description)).toContain(PASSWORD);
    expect(docToText((await json(owner.get(`/pages/${pageId}`))).body)).toContain(KEY);
  });

  it('round-trips a password policy without a refusal', async () => {
    const task = out(await run.callTool({ name: 'get_task', arguments: { taskId: policyTaskRef } }));
    expect(task.text).toBe('Password policy: 12-character minimum\nSessions end after 30 minutes.');
    out(await run.callTool({ name: 'update_task', arguments: { taskId: policyTaskRef, text: `${task.text}\nLockout after 5 tries.`, expectedVersion: task.version } }));
    const stored = await json(reqAs(users.owner!.cookie).get(`/tasks/${encodeURIComponent(policyTaskRef)}`));
    expect(docToText(stored.description)).toBe('Password policy: 12-character minimum\nSessions end after 30 minutes.\nLockout after 5 tries.');
  });

  it('still saves a change that leaves the marked text out', async () => {
    const task = out(await run.callTool({ name: 'get_task', arguments: { taskId: taskRef } }));
    out(await run.callTool({ name: 'update_task', arguments: { taskId: taskRef, priority: 'high', expectedVersion: task.version } }));
    const stored = await json(reqAs(users.owner!.cookie).get(`/tasks/${taskId}`));
    expect(stored.priority).toBe('high');
    expect(stored.title).toContain(KEY);
  });
});
