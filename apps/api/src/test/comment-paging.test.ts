/**
 * A long comment thread stays bounded for an agent (ORD-64): the comments
 * route pages newest first once a limit or cursor is passed, get_task answers
 * the latest page with a cursor to the older ones, and the agent's brief
 * quotes only the latest comments and says how to read the rest. The task
 * page still reads the whole thread, oldest first.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { monotonicFactory } from 'ulid';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '@ordi/mcp/server';
import { OrdiClient, OrdiApiError } from '@ordi/mcp/client';
import { getDb, schema } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { buildTaskBrief, BRIEF_COMMENT_LIMIT } from '../domains/agents/prompt';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: ReturnType<typeof reqAs>;
let projectId = '';
let taskId = '';
/** Comment ids in the order they were written, oldest first. */
let written: string[] = [];
let deletedId = '';

const TOTAL = 45;
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/** An OrdiClient that speaks to the test app instead of a socket. */
function clientFor(cookie: string): OrdiClient {
  const client = new OrdiClient({ baseUrl: 'http://test', token: 'session' });
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await app.request(`/api/v1${path}`, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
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

async function connectMcp(cookie: string): Promise<Client> {
  const server = buildServer(clientFor(cookie));
  const client = new Client({ name: 'test-agent', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const out = (res: any) => JSON.parse(res.content[0].text);

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Content', revenueSource: 'none' }));
  projectId = (await json(owner.post('/projects', { name: 'Long threads', key: 'LTH', projectTypeId: type.id }))).id;
  taskId = (await json(owner.post('/tasks', { projectId, title: 'Much discussed' }))).id;

  // Written straight to the table so ids and times rise together, one per
  // second: the order every reader below is checked against.
  const id = monotonicFactory();
  const start = Date.parse('2026-11-01T10:00:00Z');
  const rows = Array.from({ length: TOTAL + 1 }, (_, i) => ({
    id: id(start + i * 1000), taskId, authorId: users.owner!.userId, body: doc(`Comment ${i + 1}`),
    createdAt: new Date(start + i * 1000), updatedAt: new Date(start + i * 1000),
  }));
  // One of them is deleted and must appear on no page.
  deletedId = rows[10]!.id;
  const { db } = getDb();
  await db.insert(schema.comments).values(rows.map((r) => (r.id === deletedId ? { ...r, deletedAt: new Date() } : r)));
  written = rows.map((r) => r.id).filter((x) => x !== deletedId);
  expect(written).toHaveLength(TOTAL);
});

describe('the comments route', () => {
  it('pages newest first, and the cursor reaches every older comment once', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `limit=20${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await json(owner.get(`/tasks/${taskId}/comments?${qs}`));
      seen.push(...(res.data as { id: string }[]).map((c) => c.id));
      cursor = res.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    // Newest first across the pages, nothing skipped, nothing twice, the
    // deleted comment nowhere.
    expect(seen).toEqual([...written].reverse());
    expect(seen).not.toContain(deletedId);
  });

  it('answers the first page with the latest comments', async () => {
    const res = await json(owner.get(`/tasks/${taskId}/comments?limit=5`));
    expect(res.data.map((c: { id: string }) => c.id)).toEqual(written.slice(-5).reverse());
    expect(res.nextCursor).toEqual(expect.any(String));
  });

  it('still answers the whole thread oldest first without limit or cursor, as the task page reads it', async () => {
    const all = await json(owner.get(`/tasks/${taskId}/comments`));
    expect(all.data.map((c: { id: string }) => c.id)).toEqual(written);
    expect(all.nextCursor).toBeUndefined();
    const card = await json(owner.get(`/tasks/${taskId}?include=comments`));
    expect(card.comments.map((c: { id: string }) => c.id)).toEqual(written);
  });
});

describe('get_task over the real api', () => {
  it('answers the latest comments, then pages back to the first by cursor', async () => {
    const mcp = await connectMcp(users.owner!.cookie);
    const card = out(await mcp.callTool({ name: 'get_task', arguments: { taskId } }));
    expect(card.title).toBe('Much discussed');
    expect(card.comments.map((c: { id: string }) => c.id)).toEqual(written.slice(-20));
    expect(card.comments.at(-1).text).toBe(`Comment ${TOTAL + 1}`);
    expect(card.next).toContain('commentsCursor');

    const read: string[] = [...card.comments.map((c: { id: string }) => c.id)];
    let cursor: string | null = card.olderCommentsCursor;
    while (cursor) {
      const older = out(await mcp.callTool({ name: 'get_task', arguments: { taskId, commentsCursor: cursor } }));
      expect(older.title).toBeUndefined();
      read.unshift(...older.comments.map((c: { id: string }) => c.id));
      cursor = older.olderCommentsCursor;
      if (!cursor) expect(older.next).toBeUndefined();
    }
    expect(read).toEqual(written);
  });

  it('list_tasks continues by cursor through the api', async () => {
    for (let i = 0; i < 4; i++) await json(owner.post('/tasks', { projectId, title: `Extra ${i}` }));
    const mcp = await connectMcp(users.owner!.cookie);
    const first = out(await mcp.callTool({ name: 'list_tasks', arguments: { project: 'LTH', limit: 2 } }));
    expect(first.data).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.next).toContain('cursor');

    const ids: string[] = first.data.map((t: { id: string }) => t.id);
    let cursor: string | null = first.nextCursor;
    while (cursor) {
      const more = out(await mcp.callTool({ name: 'list_tasks', arguments: { project: 'LTH', limit: 2, cursor } }));
      ids.push(...more.data.map((t: { id: string }) => t.id));
      cursor = more.nextCursor;
    }
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });
});

describe('the agent brief', () => {
  const ctx = () => ({
    taskId, ref: 'LTH-1', title: 'Much discussed', projectKey: 'LTH', projectName: 'Long threads',
    completionCategory: 'in_review', completionStatusName: null, branch: null, repoFullName: null,
    agentName: 'Claude', instructions: '', followUpCommentId: null, connectorSlugs: [],
  });

  it('quotes only the latest comments, oldest first, and says how to read the older ones', async () => {
    const brief = await buildTaskBrief(ctx());
    const quoted = [...brief.matchAll(/> Comment (\d+)/g)].map((m) => Number(m[1]));
    const expected = Array.from({ length: BRIEF_COMMENT_LIMIT }, (_, i) => TOTAL + 1 - BRIEF_COMMENT_LIMIT + 1 + i);
    expect(quoted).toEqual(expected);
    expect(brief).toContain(`Only the latest ${BRIEF_COMMENT_LIMIT} comments are quoted`);
    expect(brief).toContain(`get_task with taskId "${taskId}"`);
  });

  it('still quotes the reply a follow-up answers when it is older than the latest comments', async () => {
    const brief = await buildTaskBrief({ ...ctx(), followUpCommentId: written[0]! });
    expect(brief).toContain('> Comment 1\n');
  });
});
