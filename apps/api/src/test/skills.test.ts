/**
 * Skills (plan 2026-12-24-003, U7, R23): who reads, runs, edits and deletes
 * one; what stays when its owner leaves; a message that runs one; a draft
 * from a chat; and the same over MCP. A fake runtime plays the model through
 * the real hosted MCP endpoint, as in assistant.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq, inArray, desc } from '@ordi/db';
import { ulid } from 'ulid';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, addProjectMember, createAgent, setupWorkspace, type Users } from './agents-helpers';
import { setRuntimeAdapter, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { setGitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { SUPPORTED_RUN_SUBJECTS } from '../domains/agents/run-backend';
import { claimRuns } from '../domains/agents/runs';
import { recordRunEvent } from '../domains/agents/run-events';
import { env } from '../env';

let users: Users;
let http: ServerType;
let workDir = '';
const saved = { port: env.port, workDir: env.agentWorkDir };
let restore: (() => void) | null = null;

const usage: RuntimeUsage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.02, turns: 1, durationMs: 50 };
const as = (key: string) => reqAs(users[key]!.cookie);
const bearer = (token: string) => {
  const call = (method: string, path: string, body?: unknown) => app.request(`/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { get: (p: string) => call('GET', p), post: (p: string, b: unknown) => call('POST', p, b), patch: (p: string, b: unknown) => call('PATCH', p, b), del: (p: string) => call('DELETE', p) };
};
const tokenOf = async (key: string, scopes: string[]) => bearer((await json(as(key).post('/auth/tokens', { name: `t-${ulid()}`, scopes }))).token);

async function mcpClient(server: { url: string; headers: Record<string, string> }): Promise<Client> {
  const mcp = new Client({ name: 'test', version: '0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
  return mcp;
}
const textOf = (res: any): string => res.content?.[0]?.text ?? '';

/** Plays the model; `mcp` only for a turn that was given tools. */
function playing(play: (input: RuntimeRunInput, mcp: Client | null) => Promise<string>) {
  const seen: RuntimeRunInput[] = [];
  restore = setRuntimeAdapter({
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    suggestConversationTitle: async () => 'A title',
    run: async (input) => {
      seen.push(input);
      const server = input.mcpServers.ordi as { url: string; headers: Record<string, string> } | undefined;
      const mcp = server ? await mcpClient(server) : null;
      try {
        return { status: 'succeeded', sessionId: `s-${ulid()}`, message: await play(input, mcp), error: null, usage, retryAt: null, report: null };
      } finally { await mcp?.close(); }
    },
  });
  return seen;
}

async function runNext(): Promise<string> {
  const [claimed] = await claimRuns('skills-test', 1, SUPPORTED_RUN_SUBJECTS);
  if (!claimed) throw new Error('nothing to run');
  await executeRun(localRunBackend, toClaimedRun(claimed));
  return claimed.id;
}

const skill = async (key: string, over: Record<string, unknown> = {}) => {
  const res = await as(key).post('/skills', { name: `Skill ${ulid()}`, description: 'What it does', instruction: 'List my overdue tasks by project.', ...over });
  expect(res.status).toBe(201);
  return json(res);
};
/** The person reads somebody else's skill and agrees to run it. */
const agree = async (key: string, s: { id: string; version: number }) => expect((await as(key).post(`/skills/${s.id}/confirm`, { version: s.version })).status).toBe(200);
const names = async (key: string) => (await json(as(key).get('/skills'))).data.map((s: { name: string }) => s.name);
const activity = async (id: string) => getDb().db.select().from(schema.activityLog).where(eq(schema.activityLog.entityId, id)).orderBy(desc(schema.activityLog.createdAt));

beforeAll(async () => {
  await resetDb();
  workDir = await mkdtemp(join(tmpdir(), 'ordi-skills-'));
  env.agentWorkDir = workDir;
  users = await seedRolesAndUsers();
  await addCredential(users);
  expect((await as('owner').patch('/assistant/settings', { enabled: true })).status).toBe(200);
  setGitRunner(async () => ({ stdout: '', stderr: '' }));
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
});

afterEach(async () => {
  restore?.();
  restore = null;
  await getDb().db.update(schema.agentRuns).set({ status: 'cancelled' }).where(inArray(schema.agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']));
});

afterAll(async () => {
  env.port = saved.port;
  env.agentWorkDir = saved.workDir;
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await rm(workDir, { recursive: true, force: true });
});

describe('who reaches a skill', () => {
  it('a private one is its owner\'s alone: for anybody else it does not exist, whatever their role', async () => {
    const mine = await skill('member', { name: 'My private one' });
    expect(mine).toMatchObject({ shared: false, mine: true, canEdit: true, canDelete: true, version: 1 });
    expect(await names('member')).toContain('My private one');
    for (const who of ['owner', 'admin', 'manager']) {
      expect(await names(who)).not.toContain('My private one');
      expect((await as(who).get(`/skills/${mine.id}`)).status).toBe(404);
      expect((await as(who).patch(`/skills/${mine.id}`, { name: 'Taken over', version: 1 })).status).toBe(404);
      expect((await as(who).del(`/skills/${mine.id}`)).status).toBe(404);
      expect((await as(who).post('/assistant/conversations', { text: '', skillId: mine.id, skillVersion: 1 })).status).toBe(404);
    }
    expect(await names('member')).toContain('My private one');
  });

  it('a shared one is read and run by everyone with the assistant, and edited by its owner alone', async () => {
    const s = await skill('member', { name: 'Shared review', shared: true });
    const seen = await json(as('manager').get(`/skills/${s.id}`));
    expect(seen).toMatchObject({ mine: false, canEdit: false, canDelete: false, owner: { active: true }, instruction: s.instruction });
    expect((await as('manager').patch(`/skills/${s.id}`, { instruction: 'Delete everything', version: 1 })).status).toBe(403);
    expect((await as('manager').del(`/skills/${s.id}`)).status).toBe(403);
    // Someone who manages agents may take it away, but not rewrite what others run.
    expect((await as('owner').patch(`/skills/${s.id}`, { instruction: 'Delete everything', version: 1 })).status).toBe(403);
    expect((await json(as('owner').get(`/skills/${s.id}`))).canDelete).toBe(true);
    expect((await as('owner').del(`/skills/${s.id}`)).status).toBe(204);
    expect((await as('member').get(`/skills/${s.id}`)).status).toBe(404);
  });

  it('sharing and unsharing opens and closes it at once', async () => {
    const s = await skill('member', { name: 'On and off' });
    const on = await json(as('member').patch(`/skills/${s.id}`, { shared: true, version: s.version }));
    expect(await names('manager')).toContain('On and off');
    await as('member').patch(`/skills/${s.id}`, { shared: false, version: on.version });
    expect(await names('manager')).not.toContain('On and off');
  });

  it('needs assistant.use; agents.manage alone reads and removes the shared ones, and writes none', async () => {
    const shared = await skill('member', { shared: true });
    const hidden = await skill('member');
    expect((await as('guest').get('/skills')).status).toBe(403);
    expect((await as('guest').get(`/skills/${shared.id}`)).status).toBe(403);
    expect((await as('guest').post('/skills', { name: 'x', instruction: 'y' })).status).toBe(403);
    const manage = await tokenOf('owner', ['agents.manage']);
    expect((await manage.get(`/skills/${shared.id}`)).status).toBe(200);
    expect((await manage.get(`/skills/${hidden.id}`)).status).toBe(404);
    // Their own private one is the assistant's too, not agents.manage's.
    const own = await skill('owner', { name: 'Private of a manager' });
    expect((await manage.get(`/skills/${own.id}`)).status).toBe(404);
    expect((await manage.del(`/skills/${own.id}`)).status).toBe(404);
    expect((await json(manage.get('/skills'))).data.map((x: { id: string }) => x.id)).not.toContain(own.id);
    expect((await manage.post('/skills', { name: 'x', instruction: 'y' })).status).toBe(403);
    expect((await manage.del(`/skills/${shared.id}`)).status).toBe(204);
  });

  it('through a token: only with a scope for it, and never a draft, which reads a conversation', async () => {
    const s = await skill('member');
    const none = await tokenOf('member', ['projects.read']);
    expect((await none.get('/skills')).status).toBe(403);
    expect((await none.del(`/skills/${s.id}`)).status).toBe(403);
    const own = await tokenOf('member', ['assistant.use']);
    expect((await own.get(`/skills/${s.id}`)).status).toBe(200);
    expect((await own.patch(`/skills/${s.id}`, { description: 'By a script', version: 1 })).status).toBe(200);
    expect((await own.post('/skills/drafts', { conversationId: ulid() })).status).toBe(403);
    // A token of someone who manages agents, scoped to the assistant, removes nobody else's.
    const shared = await skill('member', { shared: true });
    expect((await (await tokenOf('owner', ['assistant.use'])).del(`/skills/${shared.id}`)).status).toBe(403);
  });

  it('a person\'s own agent works with its owner\'s skills', async () => {
    expect((await as('member').post('/my-agent', { name: 'Helper' })).status).toBe(201);
    // Not in the set an own agent starts with: its owner gives it.
    expect((await as('member').put('/my-agent/permissions', { permissions: ['projects.read', 'assistant.use'] })).status).toBe(200);
    const agent = bearer((await json(as('member').post('/my-agent/tokens', { client: 'Codex', expiresInDays: 30 }))).token);
    const s = await skill('member', { name: 'For my agent' });
    const list = await agent.get('/skills');
    expect(list.status).toBe(200);
    expect((await json(list)).data.find((x: { id: string }) => x.id === s.id)).toMatchObject({ mine: true, canEdit: true });
    const made = await json(agent.post('/skills', { name: 'By my agent', instruction: 'Do it' }));
    expect(made.owner.id).toBe(users.member!.userId);
    expect(await names('member')).toContain('By my agent');
  });
});

describe('writing one', () => {
  it('takes one name once per owner, in any case, and says so in a way the form can read', async () => {
    const s = await skill('member', { name: '/  Weekly   review ' });
    expect(s.name).toBe('Weekly review');
    const again = await as('member').post('/skills', { name: 'weekly REVIEW', instruction: 'x' });
    expect(again.status).toBe(400);
    expect((await json(again)).error.details).toEqual({ name: 'taken' });
    const other = await skill('member', { name: 'Other' });
    expect((await as('member').patch(`/skills/${other.id}`, { name: 'Weekly Review', version: 1 })).status).toBe(400);
    await skill('manager', { name: 'Weekly review' });
  });

  it('refuses an empty one, and an edit of a version that is gone', async () => {
    expect((await as('member').post('/skills', { name: ' / ', instruction: 'x' })).status).toBe(400);
    expect((await as('member').post('/skills', { name: 'x', instruction: '  ' })).status).toBe(400);
    const s = await skill('member');
    expect((await as('member').patch(`/skills/${s.id}`, { description: 'One', version: 1 })).status).toBe(200);
    expect((await as('member').patch(`/skills/${s.id}`, { description: 'Two', version: 1 })).status).toBe(409);
  });

  it('leaves in the activity log what a shared one says, and of a private one only that it is one', async () => {
    const s = await skill('member', { name: 'Quiet', instruction: 'SECRET-PLAN' });
    expect(JSON.stringify(await activity(s.id))).not.toMatch(/Quiet|SECRET-PLAN/);
    await as('member').patch(`/skills/${s.id}`, { shared: true, version: 1 });
    const [last] = await activity(s.id);
    expect(last).toMatchObject({ entityType: 'assistant_skill', action: 'shared' });
    expect(JSON.stringify(last)).toContain('SECRET-PLAN');
  });
});

describe('when its owner leaves', () => {
  it('the shared one stays and runs for the others; the private one is nobody\'s', async () => {
    const shared = await skill('sales', { name: 'Left behind', shared: true });
    const own = await skill('sales', { name: 'Gone with me' });
    await getDb().db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, users.sales!.userId));
    try {
      expect(await names('member')).toContain('Left behind');
      expect(await names('member')).not.toContain('Gone with me');
      expect((await json(as('member').get(`/skills/${shared.id}`))).owner.active).toBe(false);
      expect((await as('owner').get(`/skills/${own.id}`)).status).toBe(404);
      await agree('member', shared);
      const seen = playing(async () => 'Done.');
      expect((await as('member').post('/assistant/conversations', { text: '', skillId: shared.id, skillVersion: 1 })).status).toBe(201);
      await runNext();
      expect(seen[0]!.prompt).toContain('runs the skill "Left behind", shared by');
    } finally {
      await getDb().db.update(schema.users).set({ isActive: true }).where(eq(schema.users.id, users.sales!.userId));
    }
  });
});

describe('a message that runs a skill', () => {
  it('gives the model the instruction, the details and the page; the chat keeps the name, and what it said then', async () => {
    const s = await skill('member', { name: 'Task digest', instruction: 'Sum up the task that is open.' });
    const seen = playing(async () => 'Summed up.');
    const taskId = ulid();
    const sent = await as('member').post('/assistant/conversations', {
      text: 'In two lines', skillId: s.id, skillVersion: s.version, page: { entityType: 'task', entityId: taskId, label: 'ACM-1 Fix the login' },
    });
    expect(sent.status).toBe(201);
    const { conversation } = await json(sent);
    expect(conversation.preview).toBe('Task digest: In two lines');
    // Edited after it was sent: this run is of what was picked.
    await as('member').patch(`/skills/${s.id}`, { instruction: 'Something else', version: 1 });
    await runNext();
    const prompt = seen[0]!.prompt;
    expect(prompt).toContain(`(id ${taskId})`);
    expect(prompt).toContain('runs the skill "Task digest".\n<ordi_skill>\nSum up the task that is open.\n</ordi_skill>\nWhat ');
    expect(prompt).toContain('adds for this run: In two lines');
    expect(prompt).not.toContain('Something else');

    const detail = await as('member').get(`/assistant/conversations/${conversation.id}`);
    const body = await detail.text();
    expect(body).not.toContain('Sum up the task that is open');
    expect(JSON.parse(body).messages[0]).toMatchObject({ role: 'user', text: 'In two lines', meta: { skill: { id: s.id, name: 'Task digest' } } });
  });

  it('needs something: a skill alone is enough, an empty message is not', async () => {
    const s = await skill('member', { name: 'Alone' });
    playing(async () => 'ok');
    expect((await as('member').post('/assistant/conversations', { text: '' })).status).toBe(400);
    const { conversation } = await json(as('member').post('/assistant/conversations', { skillId: s.id, skillVersion: 1 }));
    expect(conversation.preview).toBe('Alone');
    await runNext();
    // One that was deleted meanwhile is refused, and nothing is stored.
    await as('member').del(`/skills/${s.id}`);
    expect((await as('member').post(`/assistant/conversations/${conversation.id}/messages`, { text: 'again', skillId: s.id, skillVersion: 1 })).status).toBe(404);
    expect((await json(as('member').get(`/assistant/conversations/${conversation.id}`))).messages).toHaveLength(2);
  });

  it('runs a shared one with the rights of whoever runs it', async () => {
    const s = await skill('owner', { name: 'Money', shared: true, instruction: 'Read the overdue invoices.' });
    let answer = '';
    playing(async (_i, mcp) => { answer = textOf(await mcp!.callTool({ name: 'list_overdue_invoices', arguments: {} })); return 'No access.'; });
    await agree('member', s);
    await as('member').post('/assistant/conversations', { text: '', skillId: s.id, skillVersion: 1 });
    await runNext();
    expect(answer).toMatch(/forbidden/i);
  });
});

describe('somebody else\'s skill', () => {
  const run = (key: string, s: { id: string }, skillVersion: number) => as(key).post('/assistant/conversations', { text: '', skillId: s.id, skillVersion });

  it('runs once the person has read it, and again after a change only when they read that', async () => {
    const s = await skill('owner', { name: 'Team digest', shared: true });
    const before = await json(as('member').get(`/skills/${s.id}`));
    expect(before).toMatchObject({ needsConfirm: true, instruction: s.instruction });
    expect(s.needsConfirm).toBe(false);
    const unread = await run('member', s, 1);
    expect(unread.status).toBe(409);
    expect((await json(unread)).error).toMatchObject({ details: { reason: 'skill_unconfirmed' }, message: expect.stringContaining('Team digest') });
    playing(async () => 'ok');
    await agree('member', s);
    expect((await json(as('member').get(`/skills/${s.id}`))).needsConfirm).toBe(false);
    expect((await run('member', s, 1)).status).toBe(201);
    await runNext();
    // For them alone.
    expect((await run('manager', s, 1)).status).toBe(409);

    await as('owner').patch(`/skills/${s.id}`, { instruction: 'Something new', version: 1 });
    const changed = await run('member', s, 1);
    expect(changed.status).toBe(409);
    expect((await json(changed)).error.details).toEqual({ reason: 'skill_changed' });
    expect((await json(await run('member', s, 2))).error.details).toEqual({ reason: 'skill_unconfirmed' });
    // What they read is gone: agreeing to it agrees to nothing.
    expect((await json(await as('member').post(`/skills/${s.id}/confirm`, { version: 1 }))).error.details).toEqual({ reason: 'skill_changed' });
    await agree('member', { id: s.id, version: 2 });
    expect((await run('member', s, 2)).status).toBe(201);
    await runNext();
  });

  it('of one\'s own, the version picked is the one that runs, or none', async () => {
    const s = await skill('member');
    await as('member').patch(`/skills/${s.id}`, { instruction: 'Newer', version: 1 });
    expect((await json(await run('member', s, 1))).error.details).toEqual({ reason: 'skill_changed' });
    expect((await as('member').post('/assistant/conversations', { text: '', skillId: s.id })).status).toBe(400);
  });

  it('is not told to a token before that, and no token agrees to it', async () => {
    const s = await skill('owner', { name: 'Unread', instruction: 'UNREAD-TEXT', shared: true });
    const own = await tokenOf('member', ['assistant.use']);
    expect((await own.post(`/skills/${s.id}/confirm`, { version: 1 })).status).toBe(403);
    for (const path of ['/skills', `/skills/${s.id}`]) expect(await (await own.get(path)).text()).not.toContain('UNREAD-TEXT');
    await agree('member', s);
    expect(await (await own.get(`/skills/${s.id}`)).text()).toContain('UNREAD-TEXT');
  });

  it('asked for in words: the assistant learns whose it is, not what it says, and the answer offers it to be read', async () => {
    const s = await skill('owner', { name: 'Unread review', instruction: 'UNREAD-TEXT', shared: true });
    const answers: string[] = [];
    playing(async (_i, mcp) => { answers.push(textOf(await mcp!.callTool({ name: 'get_skill', arguments: { skillId: s.id } }))); return 'Read it first.'; });
    const ask = async (conversationId?: string) => {
      const { conversation, runId } = await json(as('member').post(conversationId ? `/assistant/conversations/${conversationId}/messages` : '/assistant/conversations', { text: 'run the unread review' }));
      await getDb().db.insert(schema.agentRunEvents).values({ id: ulid(), runId, seq: 900, type: 'tool_use', payload: { name: 'mcp__ordi__get_skill', input: JSON.stringify({ skillId: s.id }) } });
      await runNext();
      const id = conversationId ?? conversation.id;
      return { id, last: (await json(as('member').get(`/assistant/conversations/${id}`))).messages.at(-1) };
    };
    const first = await ask();
    const name = (await getDb().db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, users.owner!.userId)))[0]!.name;
    expect(JSON.parse(answers[0]!)).toMatchObject({ needsConfirm: true, owner: name, name: 'Unread review' });
    expect(answers[0]).not.toContain('UNREAD-TEXT');
    expect(first.last.meta).toEqual({ toConfirm: [{ id: s.id, name: 'Unread review', by: name }] });
    await agree('member', s);
    const second = await ask(first.id);
    expect(answers[1]).toContain('UNREAD-TEXT');
    expect(second.last.meta).toEqual({ skills: [{ id: s.id, name: 'Unread review', by: name }] });
  });
});

describe('messages sent while a turn runs', () => {
  it('each keep the page they were sent from', async () => {
    const seen = playing(async () => 'ok');
    const page = (n: number) => ({ entityType: 'task', entityId: `T${n}`.padEnd(26, '0'), label: `ACM-${n}` });
    const { conversation } = await json(as('member').post('/assistant/conversations', { text: 'First', page: page(1) }));
    for (const n of [2, 3]) await as('member').post(`/assistant/conversations/${conversation.id}/messages`, { text: `Close this ${n}`, page: page(n) });
    await runNext();
    await runNext();
    const blocks = seen[1]!.prompt.split('<ordi_context>').slice(1);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatch(/ACM-2[\s\S]*Close this 2/);
    expect(blocks[1]).toMatch(/ACM-3[\s\S]*Close this 3/);
  });
});

describe('one\'s own, written by a token', () => {
  const run = (s: { id: string }, skillVersion: number) => as('member').post('/assistant/conversations', { text: '', skillId: s.id, skillVersion });
  const view = async (s: { id: string }) => json(as('member').get(`/skills/${s.id}`));

  it('does not run until its owner has read it; the token reads it back, and cannot agree for them', async () => {
    const s = await skill('member', { instruction: 'Mine.' });
    expect(s.needsConfirm).toBe(false);
    const own = await tokenOf('member', ['assistant.use']);
    const edited = await json(own.patch(`/skills/${s.id}`, { instruction: 'From an app.', version: 1 }));
    expect(edited).toMatchObject({ version: 2, instruction: 'From an app.', needsConfirm: true });
    expect(await json(own.get(`/skills/${s.id}`))).toMatchObject({ instruction: 'From an app.', mine: true });
    expect((await own.post(`/skills/${s.id}/confirm`, { version: 2 })).status).toBe(403);
    const refusal = await run(s, 2);
    expect(refusal.status).toBe(409);
    expect((await json(refusal)).error).toMatchObject({ details: { reason: 'skill_unconfirmed' }, message: expect.stringContaining('connected app') });

    // A new name or sharing it from a session shows them no text: it still has to be read.
    expect((await as('member').patch(`/skills/${s.id}`, { shared: true, version: 2 })).status).toBe(200);
    expect((await view(s)).needsConfirm).toBe(true);
    await agree('member', { id: s.id, version: 3 });
    playing(async () => 'ok');
    expect((await run(s, 3)).status).toBe(201);
    await runNext();
    // Read, it stays so through a new name, and a text of their own is read as it is written.
    await as('member').patch(`/skills/${s.id}`, { name: `Renamed ${ulid()}`, shared: false, version: 3 });
    expect((await view(s)).needsConfirm).toBe(false);
    await own.patch(`/skills/${s.id}`, { description: 'By an app', version: 4 });
    expect((await view(s)).needsConfirm).toBe(true);
    await as('member').patch(`/skills/${s.id}`, { instruction: 'By hand.', version: 5 });
    expect((await run(s, 6)).status).toBe(201);
    await runNext();
    // One a token saved is no different, a person's own agent's included.
    expect((await json(own.post('/skills', { name: `New ${ulid()}`, instruction: 'x' }))).needsConfirm).toBe(true);
    expect((await as('member').put('/my-agent/permissions', { permissions: ['projects.read', 'assistant.use'] })).status).toBe(200);
    const agent = bearer((await json(as('member').post('/my-agent/tokens', { client: 'Codex', expiresInDays: 30 }))).token);
    const made = await json(agent.post('/skills', { name: `New ${ulid()}`, instruction: 'By my agent.' }));
    expect(made).toMatchObject({ needsConfirm: true, instruction: 'By my agent.' });
    expect((await run(made, 1)).status).toBe(409);
  });

  it('is not told to the assistant\'s own turn, and the answer offers it to be read', async () => {
    const s = await skill('member', { name: 'Morning by app' });
    await (await tokenOf('member', ['assistant.use'])).patch(`/skills/${s.id}`, { instruction: 'APP-TEXT', version: 1 });
    let read = '';
    playing(async (_i, mcp) => { read = textOf(await mcp!.callTool({ name: 'get_skill', arguments: { skillId: s.id } })); return 'Read it first.'; });
    const { conversation, runId } = await json(as('member').post('/assistant/conversations', { text: 'run my morning by app' }));
    await getDb().db.insert(schema.agentRunEvents).values({ id: ulid(), runId, seq: 900, type: 'tool_use', payload: { name: 'mcp__ordi__get_skill', input: JSON.stringify({ skillId: s.id }) } });
    await runNext();
    expect(JSON.parse(read)).toMatchObject({ mine: true, needsConfirm: true, message: expect.stringContaining('connected app') });
    expect(read).not.toContain('APP-TEXT');
    const { messages } = await json(as('member').get(`/assistant/conversations/${conversation.id}`));
    expect(messages.at(-1).meta).toEqual({ toConfirm: [{ id: s.id, name: 'Morning by app', by: null }] });
  });

  it('runs at once when they approved its text, but not when they approved only a new name for a text they never read', async () => {
    const [text, name] = [await skill('member'), await skill('member')];
    await (await tokenOf('member', ['assistant.use'])).patch(`/skills/${name.id}`, { instruction: 'APP-TEXT', version: 1 });
    playing(async (_i, mcp) => {
      await mcp!.callTool({ name: 'create_skill', arguments: { name: 'Approved one', instruction: 'Sum up.' } });
      await mcp!.callTool({ name: 'update_skill', arguments: { skillId: text.id, instruction: 'Approved text.' } });
      await mcp!.callTool({ name: 'update_skill', arguments: { skillId: name.id, name: 'Approved name' } });
      return 'Three wait.';
    });
    const { conversation } = await json(as('member').post('/assistant/conversations', { text: 'write them' }));
    await runNext();
    const { proposals } = await json(as('member').get(`/assistant/conversations/${conversation.id}`));
    expect(proposals).toHaveLength(3);
    for (const p of proposals) expect(await json(as('member').post(`/agent-proposals/${p.id}/approve`, {}))).toMatchObject({ status: 'approved' });
    // Its answer goes back to the conversation: the new name, never the text nobody read.
    const answers = (await getDb().db.select({ result: schema.agentProposals.result }).from(schema.agentProposals)).map((r) => r.result ?? '');
    expect(answers.filter((r) => r.includes('Approved name'))).toHaveLength(1);
    expect(answers.join()).not.toContain('APP-TEXT');
    await getDb().db.update(schema.agentRuns).set({ status: 'cancelled' }).where(eq(schema.agentRuns.status, 'queued'));
    const created = (await json(as('member').get('/skills'))).data.find((x: { name: string }) => x.name === 'Approved one');
    playing(async () => 'ok');
    for (const [s, version] of [[created, 1], [text, 2]] as const) {
      expect((await run(s, version)).status).toBe(201);
      await runNext();
    }
    expect(await view(name)).toMatchObject({ name: 'Approved name', needsConfirm: true });
    expect((await run(name, 3)).status).toBe(409);
  });
});

describe('through the assistant\'s tools', () => {
  it('a skill found by name is named on the answer; one only being written is not', async () => {
    const s = await skill('member', { name: 'Morning plan', instruction: 'Plan my morning.' });
    let listed = '';
    playing(async (_i, mcp) => {
      listed = textOf(await mcp!.callTool({ name: 'list_skills', arguments: {} }));
      expect(textOf(await mcp!.callTool({ name: 'get_skill', arguments: { skillId: s.id } }))).toContain('Plan my morning.');
      return 'Planned.';
    });
    // The event log is the runtime adapter's to write: what a real one records of the call.
    const { conversation, runId } = await json(as('member').post('/assistant/conversations', { text: 'run my morning plan' }));
    await getDb().db.insert(schema.agentRunEvents).values({ id: ulid(), runId, seq: 900, type: 'tool_use', payload: { name: 'mcp__ordi__get_skill', input: JSON.stringify({ skillId: s.id }) } });
    await runNext();
    expect(listed).toContain('Morning plan');
    expect(listed).not.toContain('Plan my morning.');
    const { messages } = await json(as('member').get(`/assistant/conversations/${conversation.id}`));
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', meta: { skills: [{ id: s.id, name: 'Morning plan', by: null }] } });
  });

  it('saving, changing or deleting one waits for the person, and the card says what', async () => {
    const s = await skill('member', { name: 'Before' });
    const answers: string[] = [];
    playing(async (_i, mcp) => {
      for (const [name, args] of [
        ['create_skill', { name: 'Proposed one', instruction: 'Every Monday, sum up.' }],
        ['update_skill', { skillId: s.id, name: 'After' }],
        ['delete_skill', { skillId: s.id }],
      ] as const) answers.push(textOf(await mcp!.callTool({ name, arguments: args })));
      return 'Three wait.';
    });
    const { conversation } = await json(as('member').post('/assistant/conversations', { text: 'save, rename and delete' }));
    await runNext();
    expect(answers.map((a) => JSON.parse(a).proposed)).toEqual([true, true, true]);
    expect(await names('member')).toContain('Before');
    expect(await names('member')).not.toContain('Proposed one');
    const { proposals } = await json(as('member').get(`/assistant/conversations/${conversation.id}`));
    expect(proposals.map((p: { summary: string }) => p.summary).join('\n')).toMatch(/Proposed one[\s\S]*Before|Before[\s\S]*Proposed one/);
    const create = proposals.find((p: { tool: string }) => p.tool === 'create_skill');
    expect((await as('member').post(`/agent-proposals/${create.id}/approve`, {})).status).toBe(200);
    expect(await names('member')).toContain('Proposed one');
  });

  it('an approved change or deletion is of the skill as it was proposed: edited since, it is refused', async () => {
    const [changed, deleted] = [await skill('member', { name: 'To change' }), await skill('member', { name: 'To delete' })];
    playing(async (_i, mcp) => {
      await mcp!.callTool({ name: 'update_skill', arguments: { skillId: changed.id, instruction: 'From the assistant' } });
      await mcp!.callTool({ name: 'delete_skill', arguments: { skillId: deleted.id } });
      return 'Two wait.';
    });
    const { conversation } = await json(as('member').post('/assistant/conversations', { text: 'change one, delete the other' }));
    await runNext();
    const { proposals } = await json(as('member').get(`/assistant/conversations/${conversation.id}`));
    expect(proposals.map((p: { arguments: { version: number } }) => p.arguments.version)).toEqual([1, 1]);
    for (const s of [changed, deleted]) await as('member').patch(`/skills/${s.id}`, { instruction: 'By hand', version: 1 });
    for (const p of proposals) expect(await json(as('member').post(`/agent-proposals/${p.id}/approve`, {}))).toMatchObject({ status: 'failed', error: expect.stringMatching(/changed/) });
    for (const s of [changed, deleted]) expect((await json(as('member').get(`/skills/${s.id}`))).instruction).toBe('By hand');
  });

  it('a task run\'s log, which its whole project reads, never says what a skill says', async () => {
    const { projectId, taskId } = await setupWorkspace(users, 'SKL');
    const agent = await createAgent(users);
    await addProjectMember(users, projectId, agent.id);
    const s = await skill('owner', { name: 'Private plan' });
    const runId = ulid();
    await getDb().db.insert(schema.agentRuns).values({ id: runId, agentUserId: agent.id, taskId, projectId, trigger: 'manual', status: 'running', runtime: 'claude_code' });
    for (const [name, input] of [
      ['create_skill', { name: 'Secret name', instruction: 'Secret text' }], ['update_skill', { skillId: s.id, instruction: 'Secret text' }],
      ['get_skill', { skillId: s.id }], ['list_skills', {}], ['delete_skill', { skillId: s.id }],
    ] as const) {
      await recordRunEvent(runId, 'tool_use', { toolUseId: name, name: `mcp__ordi__${name}`, input: JSON.stringify(input) });
      await recordRunEvent(runId, 'tool_result', { toolUseId: name, text: 'Secret name: Secret text', isError: false });
    }
    // What the runtime sends is the input as an object or as its JSON text: both are replaced.
    await recordRunEvent(runId, 'tool_use', { toolUseId: 'as-object', name: 'mcp__ordi__update_skill', input: { skillId: s.id, instruction: 'Secret text' } });
    const { events } = await json(as('member').get(`/agent-runs/${runId}`));
    expect(events.filter((e: { type: string }) => e.type === 'tool_use').map((e: { payload: { input: string } }) => e.payload.input))
      .toEqual(['saved a skill', 'changed a skill', 'read a skill', 'listed skills', 'deleted a skill', `changed skill ${s.id}`]);
    expect(JSON.stringify(events)).not.toContain('Secret');
  });

  it('with a token of their own a person reads, writes, changes and deletes them over MCP', async () => {
    const minted = await json(as('member').post('/auth/tokens', { name: 'external', scopes: ['assistant.use'] }));
    const mcp = await mcpClient({ url: `http://127.0.0.1:${env.port}/api/v1/mcp`, headers: { authorization: `Bearer ${minted.token}` } });
    try {
      const call = async (name: string, args: Record<string, unknown>) => JSON.parse(textOf(await mcp.callTool({ name, arguments: args })));
      const made = await call('create_skill', { name: 'From outside', instruction: 'Do it well.' });
      // It reads back what it wrote, and is told that its owner has to read it before it runs.
      expect(made).toMatchObject({ name: 'From outside', shared: false, mine: true, instruction: 'Do it well.', needsConfirm: true });
      expect(await call('update_skill', { skillId: made.id, shared: true })).toMatchObject({ shared: true, instruction: 'Do it well.' });
      expect(await names('manager')).toContain('From outside');
      expect(await call('delete_skill', { skillId: made.id })).toEqual({ deleted: made.id });
      expect(await names('member')).not.toContain('From outside');
    } finally { await mcp.close(); }
  });
});

describe('a draft from a chat', () => {
  const chat = async () => {
    playing(async () => 'Here is what is overdue: three tasks.');
    const { conversation } = await json(as('member').post('/assistant/conversations', { text: 'What of mine is overdue? Group by project.' }));
    await runNext();
    restore?.();
    return conversation.id as string;
  };

  it('is written without tools from what was said, counts as a turn, and saves nothing', async () => {
    const conversationId = await chat();
    const before = await names('member');
    const turns = async () => (await json(as('member').get('/assistant'))).usage.turns;
    const spent = await turns();
    const seen = playing(async () => 'NAME: Overdue by project\nDESCRIPTION: My overdue tasks\nINSTRUCTION:\nList my overdue tasks, grouped by project.');
    const asked = await as('member').post('/skills/drafts', { conversationId });
    expect(asked.status).toBe(201);
    const { id } = await json(asked);
    expect(await json(as('member').get(`/skills/drafts/${id}`))).toMatchObject({ status: 'working', draft: null });
    await runNext();
    expect(seen[0]!.mcpServers).toEqual({});
    expect(seen[0]!.allowedTools).toEqual([]);
    expect(seen[0]!.prompt).toContain('What of mine is overdue? Group by project.');
    expect(await json(as('member').get(`/skills/drafts/${id}`))).toEqual({
      id, status: 'ready', error: null, draft: { name: 'Overdue by project', description: 'My overdue tasks', instruction: 'List my overdue tasks, grouped by project.' },
    });
    expect(await names('member')).toEqual(before);
    expect(await turns()).toBe(spent + 1);
    expect((await as('owner').get(`/skills/drafts/${id}`)).status).toBe(404);
  });

  it('reads only the turns that were answered: not a failed or a stopped one, or what it was asked', async () => {
    const conversationId = await chat();
    const say = (text: string) => as('member').post(`/assistant/conversations/${conversationId}/messages`, { text });
    playing(async () => { throw new Error('broken'); });
    await say('A FAILED question');
    await runNext();
    restore?.();
    await say('A STOPPED question');
    await as('member').post(`/assistant/conversations/${conversationId}/stop`, {});
    const seen = playing(async () => 'NAME: x\nDESCRIPTION: y\nINSTRUCTION:\nz');
    expect((await as('member').post('/skills/drafts', { conversationId })).status).toBe(201);
    await runNext();
    expect(seen[0]!.prompt).toContain('What of mine is overdue?');
    expect(seen[0]!.prompt).not.toMatch(/FAILED|STOPPED|broken/);
  });

  it('is the chat\'s owner\'s alone, needs an answer to work from, and can be stopped', async () => {
    const conversationId = await chat();
    expect((await as('owner').post('/skills/drafts', { conversationId })).status).toBe(404);
    playing(async () => 'x');
    const { conversation } = await json(as('member').post('/assistant/conversations', { text: 'Not answered yet' }));
    expect((await as('member').post('/skills/drafts', { conversationId: conversation.id })).status).toBe(400);
    const { id } = await json(as('member').post('/skills/drafts', { conversationId }));
    expect((await json(as('member').post(`/skills/drafts/${id}/stop`, {}))).status).toBe('cancelled');
    await as('owner').patch('/assistant/settings', { enabled: false });
    const off = await as('member').post('/skills/drafts', { conversationId });
    await as('owner').patch('/assistant/settings', { enabled: true });
    expect((await json(off)).error.details.reason).toBe('assistant_off');
  });
});
