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
import { getDb, schema, sql } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { buildTaskBrief, BRIEF_COMMENT_LIMIT } from '../domains/agents/prompt';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: ReturnType<typeof reqAs>;
let projectId = '';
let taskId = '';
/** Comment ids in the order they were written (by time, then id), oldest first. */
let written: string[] = [];
/** Comment id → n of its "Comment n" body; n follows the time order. */
const numberOf = new Map<string, number>();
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

  // Written straight to the table, with ids that do not follow the times:
  // production mints ids before the insert, ULIDs from separate processes do
  // not rise together, and an import can backdate a comment. "Comment n" is
  // written at second n, but its id is the (17n mod 46)th of 46 rising ids,
  // so the latest comment holds the smallest id and id order is no guide.
  const mint = monotonicFactory();
  const start = Date.parse('2026-11-01T10:00:00Z');
  const ids = Array.from({ length: TOTAL + 1 }, () => mint(start));
  const at = (n: number) => new Date(start + n * 1000);
  const rows = Array.from({ length: TOTAL + 1 }, (_, i) => ({
    id: ids[((i + 1) * 17) % (TOTAL + 1)]!, taskId, authorId: users.owner!.userId, body: doc(`Comment ${i + 1}`),
    createdAt: at(i + 1), updatedAt: at(i + 1),
  }));
  // One of them is deleted and must appear on no page.
  deletedId = rows[10]!.id;
  const { db } = getDb();
  await db.insert(schema.comments).values(rows.map((r) => (r.id === deletedId ? { ...r, deletedAt: new Date() } : r)));
  // Comments 25 to 28 land within one millisecond, microseconds apart, and
  // 27 and 28 at the very same instant, so the id breaks their tie. The page
  // boundary falls inside the cluster: a cursor rounded to milliseconds
  // skips comments there.
  const cluster: Record<number, string> = { 25: '000', 26: '001', 27: '002', 28: '002' };
  const base = at(25).toISOString().slice(0, 19);
  const micros = new Map<number, number>();
  for (const [n, us] of Object.entries(cluster)) {
    await db.execute(sql`update comments set created_at = ${`${base}.000${us}Z`}::timestamptz where id = ${rows[Number(n) - 1]!.id}`);
    micros.set(Number(n), 25_000_000 + Number(us));
  }
  // The order every reader below is checked against: time, then id.
  const key = (n: number) => micros.get(n) ?? n * 1_000_000;
  const ordered = rows.map((r, i) => ({ id: r.id, n: i + 1 }))
    .sort((a, b) => key(a.n) - key(b.n) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const r of ordered) numberOf.set(r.id, r.n);
  written = ordered.map((r) => r.id).filter((x) => x !== deletedId);
  expect(written).toHaveLength(TOTAL);
  // The fixture does what it says: id order and time order disagree, and the
  // tie in the cluster is settled by id.
  expect([...written].sort()).not.toEqual(written);
  expect(written.map((x) => numberOf.get(x)).slice(23, 28)).toEqual([25, 26, 28, 27, 29]);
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

  it('refuses a cursor it did not mint instead of starting again from the latest page', async () => {
    const idOnly = Buffer.from(JSON.stringify({ id: written[5] })).toString('base64url');
    // Well-formed text, but no such day: Postgres would fail the cast with a 500.
    const noSuchDay = Buffer.from(JSON.stringify({ at: '2026-99-01T10:00:25.000002Z', id: written[5] })).toString('base64url');
    const feb30 = Buffer.from(JSON.stringify({ at: '2026-02-30T10:00:25.000002Z', id: written[5] })).toString('base64url');
    for (const cursor of ['not-a-cursor', idOnly, noSuchDay, feb30]) {
      const res = await owner.get(`/tasks/${taskId}/comments?limit=5&cursor=${cursor}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe('validation_error');
    }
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
    const quoted = [...brief.matchAll(/^Comment (\d+)$/gm)].map((m) => Number(m[1]));
    expect(quoted).toEqual(written.slice(-BRIEF_COMMENT_LIMIT).map((x) => numberOf.get(x)));
    // The latest comment by time is there, though it holds the smallest id.
    expect(quoted.at(-1)).toBe(TOTAL + 1);
    expect(brief).toContain(`Only the latest ${BRIEF_COMMENT_LIMIT} comments are quoted`);
    expect(brief).toContain(`get_task with taskId "${taskId}"`);
  });

  it('still quotes the reply a follow-up answers when it is older than the latest comments', async () => {
    const brief = await buildTaskBrief({ ...ctx(), followUpCommentId: written[0]! });
    expect(brief).toMatch(/<people_text id="\w+" source="comment" role="latest_reply"[^>]*>\nComment 1\n<\/people_text id="\w+">/);
  });

  it('with a lost session, quotes a reply among the latest comments once and points at it', async () => {
    const latest = written.at(-1)!;
    const brief = await buildTaskBrief({ ...ctx(), followUpCommentId: latest, sessionLost: true });
    expect(brief.match(new RegExp(`^Comment ${TOTAL + 1}$`, 'gm'))).toHaveLength(1);
    // Marked where it is quoted, among the comments; the others are context.
    const marked = [...brief.matchAll(/<people_text id="\w+" source="comment" role="latest_reply"[^>]*>\n(.*)\n/g)].map((m) => m[1]);
    expect(marked).toEqual([`Comment ${TOTAL + 1}`]);
    const reply = brief.slice(brief.indexOf('## Latest reply'));
    expect(reply).toContain(', quoted above under "Comments so far", is the reply this run answers');
    expect(reply).not.toContain('<people_text');
  });

  it('with a lost session, quotes a reply older than the latest comments under the latest reply', async () => {
    const brief = await buildTaskBrief({ ...ctx(), followUpCommentId: written[0]!, sessionLost: true });
    expect(brief.match(/^Comment 1$/gm)).toHaveLength(1);
    expect(brief.slice(brief.indexOf('## Latest reply'))).toMatch(/<people_text id="\w+" source="comment" role="latest_reply"[^>]*>\nComment 1\n<\/people_text id="\w+">/);
    expect(brief.slice(0, brief.indexOf('## Latest reply'))).not.toContain('role="latest_reply"');
  });
});
