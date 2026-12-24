/**
 * The ordi assistant (plan 2026-11-28-001, U5, R17-R28, R43): a person's
 * message becomes a turn – an agent run of their conversation whose token
 * acts as them – that a fake runtime plays through the real hosted MCP
 * endpoint, as a model would. AE1-AE3, AE5 and AE11, a turn queued behind a
 * running one, Stop, archive, privacy, "via ordi assistant" and the
 * session-lost rebuild.
 *
 * The MCP route needs Node's req/res and calls the API back over localhost,
 * so the app listens on a real port for this file and env.port points at it.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq, and, inArray } from '@ordi/db';
import { ulid } from 'ulid';
import { ASSISTANT_CLIENT_LABEL } from '@ordi/shared';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { setupWorkspace, addCredential, drainOutbox, type Workspace } from './agents-helpers';
import { setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { setGitRunner } from '../domains/agents/workspace';
import { executeRun, inFlightRunIds, pollOnce } from '../workers/agent-runs';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { SUPPORTED_RUN_SUBJECTS } from '../domains/agents/run-backend';
import { cancelRequested, claimRuns, loadRun, startRun } from '../domains/agents/runs';
import { recordRunEvent } from '../domains/agents/run-events';
import { broadcaster, type SSEMessage } from '../core/events';
import { generateToken } from '../lib/crypto';
import { env } from '../env';

let ws: Workspace;
let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let http: ServerType;
let workDir = '';
let invoiceId = '';
const savedPort = env.port;
const savedWorkDir = env.agentWorkDir;
let restoreAdapter: (() => void) | null = null;

const usage: RuntimeUsage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.02, turns: 1, durationMs: 50 };

type Play = (input: RuntimeRunInput, mcp: Client) => Promise<string>;

/**
 * A runtime that plays the model: it connects to the ordi MCP server the run
 * was given, with the run's own token, and does what `play` says.
 */
function playing(play: Play, opts: { title?: string; sessionLost?: boolean } = {}) {
  const seen: RuntimeRunInput[] = [];
  const adapter: RuntimeAdapter = {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    suggestConversationTitle: async () => opts.title ?? 'A title from the cheap model',
    run: async (input) => {
      seen.push(input);
      if (opts.sessionLost && input.resume) {
        return { status: 'failed', failure: 'session_lost', sessionId: input.resume, message: '', error: `No conversation found with session ID: ${input.resume}`, usage, retryAt: null, report: null };
      }
      const server = input.mcpServers.ordi as { url: string; headers: Record<string, string> };
      const mcp = new Client({ name: 'fake-model', version: '0' });
      await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
      try {
        const message = await play(input, mcp);
        return { status: 'succeeded', sessionId: `session-${ulid()}`, message, error: null, usage, retryAt: null, report: null } satisfies RuntimeOutcome;
      } finally {
        await mcp.close();
      }
    },
  };
  restoreAdapter = setRuntimeAdapter(adapter);
  return seen;
}

const textOf = (res: any): string => res.content?.[0]?.text ?? '';

/** The next due run, executed by the in-process worker end to end. */
async function runNextTurn(): Promise<string> {
  const [claimed] = await claimRuns('assistant-test-worker', 1, SUPPORTED_RUN_SUBJECTS);
  if (!claimed) throw new Error('no turn to run');
  await executeRun(localRunBackend, toClaimedRun(claimed));
  return claimed.id;
}

/** Everything queued is cancelled: every scenario starts from an empty queue. */
async function clearQueue(): Promise<void> {
  await getDb().db.update(schema.agentRuns).set({ status: 'cancelled' })
    .where(inArray(schema.agentRuns.status, ['queued', 'waiting_quota', 'claimed', 'running']));
}

const as = (key: string) => reqAs(users[key]!.cookie);

const members = new Set<string>();
/** The person may write tasks in the workspace's project. */
async function addProjectMemberOnce(key: string): Promise<void> {
  if (members.has(key)) return;
  members.add(key);
  expect((await as('owner').post(`/projects/${ws.projectId}/members`, { userId: users[key]!.userId, role: 'member', canWriteTasks: true })).status).toBeLessThan(300);
}

async function setSettings(body: Record<string, unknown>) {
  const res = await as('owner').patch('/assistant/settings', body);
  expect(res.status).toBe(200);
  return json(res);
}

beforeAll(async () => {
  await resetDb();
  workDir = await mkdtemp(join(tmpdir(), 'ordi-assistant-'));
  env.agentWorkDir = workDir;
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'AST');
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-assistant-primary-key', slot: 'primary' });
  setGitRunner(async () => ({ stdout: '', stderr: '' }));

  const { db } = getDb();
  const companyId = ulid();
  await db.insert(schema.companies).values({ id: companyId, name: 'Acme' });
  invoiceId = ulid();
  await db.insert(schema.invoices).values({ id: invoiceId, companyId, number: 'INV-0042', issueDate: '2026-11-28', publicToken: generateToken() });

  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
});

afterEach(() => { restoreAdapter?.(); restoreAdapter = null; });

afterAll(async () => {
  env.port = savedPort;
  env.agentWorkDir = savedWorkDir;
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await rm(workDir, { recursive: true, force: true });
});

describe('who may use the assistant', () => {
  it('is a permission of every preset role for people, not of Guest or Agent (R17)', async () => {
    for (const key of ['owner', 'admin', 'manager', 'sales', 'member', 'finance', 'hr']) {
      expect((await json(as(key).get('/me'))).permissions, key).toContain('assistant.use');
    }
    expect((await json(as('guest').get('/me'))).permissions).not.toContain('assistant.use');
    expect((await as('guest').get('/assistant')).status).toBe(403);
    expect((await as('guest').post('/assistant/conversations', { text: 'Hi' })).status).toBe(403);
  });

  it('starts no turn while the assistant is off, or without a Claude credential, and says which (R23)', async () => {
    await clearQueue();
    let res = await as('member').post('/assistant/conversations', { text: 'Hi' });
    expect(res.status).toBe(422);
    expect((await json(res)).error.details).toMatchObject({ reason: 'assistant_off' });
    expect((await json(as('member').get('/assistant'))).refusal).toMatchObject({ reason: 'assistant_off' });

    // Only a holder of agents.manage turns it on.
    expect((await as('member').patch('/assistant/settings', { enabled: true })).status).toBe(403);
    await setSettings({ enabled: true });

    const { db } = getDb();
    await db.update(schema.agentCredentials).set({ status: 'revoked' });
    res = await as('member').post('/assistant/conversations', { text: 'Hi' });
    expect(res.status).toBe(422);
    expect((await json(res)).error.details).toMatchObject({ reason: 'no_credential' });
    await db.update(schema.agentCredentials).set({ status: 'active' });
    expect((await json(as('member').get('/assistant'))).refusal).toBeNull();
  });

  it('takes no turn from an API token: its token would carry the whole role', async () => {
    const created = await json(as('member').post('/auth/tokens', { name: 'script', scopes: ['projects.read', 'assistant.use'] }));
    const res = await app.request('/api/v1/assistant/conversations', {
      method: 'POST', headers: { Authorization: `Bearer ${created.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hi' }),
    });
    expect(res.status).toBe(403);
  });
});

describe('a turn', () => {
  beforeAll(async () => { await setSettings({ enabled: true }); });

  it('AE1: moves the overdue tasks to the next cycle as the person, via ordi assistant, and notifies them of none of it', async () => {
    await clearQueue();
    const owner = as('owner');
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const yesterday = day(-1);
    const statuses = (await json(owner.get(`/projects/${ws.projectId}/task-statuses`))).data as { id: string; category: string; name: string }[];
    const inProgress = statuses.find((s) => s.category === 'in_progress')!;
    const current = await json(owner.post('/cycles', { projectId: ws.projectId, name: 'This week', startDate: day(-6), endDate: day(1) }));
    const next = await json(owner.post('/cycles', { projectId: ws.projectId, name: 'Next week', startDate: day(2), endDate: day(9) }));
    const overdue: string[] = [];
    for (const title of ['Draft the brief', 'Pick photos', 'Write captions', 'Book the studio']) {
      overdue.push((await json(owner.post('/tasks', {
        projectId: ws.projectId, title, statusId: ws.todoStatusId, dueDate: yesterday, cycleId: current.id,
        assigneeIds: [ws.users.member!.userId, ws.users.owner!.userId],
      }))).id);
    }
    await drainOutbox();
    const { db } = getDb();
    const notificationsBefore = (await db.select().from(schema.notifications).where(eq(schema.notifications.userId, ws.users.member!.userId))).length;

    // Moving a task is update_task without its text or title: it runs at
    // once under the assistant's policy, and is no proposal (ORD-47).
    const answers: any[] = [];
    const seen = playing(async (_input, mcp) => {
      for (const taskId of overdue) answers.push(await mcp.callTool({ name: 'update_task', arguments: { taskId, cycle: 'Next week' } }));
      for (const taskId of overdue) await mcp.callTool({ name: 'update_task_status', arguments: { taskId, statusId: inProgress.id } });
      await mcp.callTool({ name: 'comment_on_task', arguments: { taskId: overdue[0]!, text: 'Moved with the other overdue ones.' } });
      return 'Moved the four overdue tasks to Next week: Draft the brief, Pick photos, Write captions, Book the studio.';
    }, { title: 'Overdue tasks moved' });

    const created = await as('member').post('/assistant/conversations', {
      text: 'Move the overdue tasks to the next cycle and mark them in progress', page: { entityType: 'project', entityId: ws.projectId, label: 'Project AST' },
    });
    expect(created.status).toBe(201);
    const body = await json(created);
    expect(body.runId).toBeTruthy();
    expect(body.queued).toBe(false);
    const queued = await loadRun(body.runId);
    // The person's own run: their id, no agent profile behind it.
    expect(queued).toMatchObject({ subject: 'conversation', conversationId: body.conversation.id, agentUserId: ws.users.member!.userId, requestedBy: ws.users.member!.userId, taskId: null });

    await runNextTurn();
    const done = await loadRun(body.runId);
    expect(done.status).toBe('succeeded');

    // The token was the person's, named for the client, asking before irreversible actions, short-lived and revoked.
    const [token] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, done.tokenId!));
    expect(token).toMatchObject({ userId: ws.users.member!.userId, name: ASSISTANT_CLIENT_LABEL, purpose: 'assistant', confirmPolicy: 'irreversible' });
    expect(token!.expiresAt!.getTime() - token!.createdAt.getTime()).toBeLessThanOrEqual(15 * 60_000 + 1000);
    expect(token!.revokedAt).toBeTruthy();

    // MCP only, with the assistant's rules and the page in the turn.
    const input = seen[0]!;
    expect(input.builtInTools).toBe(false);
    expect(Object.keys(input.mcpServers)).toEqual(['ordi']);
    expect(input.systemAppend).toContain('You are the ordi assistant');
    expect(input.systemAppend).toContain('"proposed": true');
    expect(input.prompt).toMatch(/^<ordi_context>\nPerson: Member · language English · timezone UTC\nToday: \w+day, \d{4}-\d{2}-\d{2}\nPage: project "Project AST" \(id /);
    expect(input.prompt.endsWith('Move the overdue tasks to the next cycle and mark them in progress')).toBe(true);
    expect(input.maxTurns).toBe(40);

    // The work, as the person via ordi assistant, and nothing waiting for approval.
    for (const res of answers) {
      expect(res.isError, textOf(res)).toBeFalsy();
      expect(JSON.parse(textOf(res)).proposed).toBeUndefined();
    }
    expect(await db.select().from(schema.agentProposals).where(eq(schema.agentProposals.conversationId, body.conversation.id))).toEqual([]);
    const moved = await db.select({ statusId: schema.tasks.statusId, cycleId: schema.tasks.cycleId }).from(schema.tasks).where(inArray(schema.tasks.id, overdue));
    expect(moved.every((t) => t.statusId === inProgress.id && t.cycleId === next.id)).toBe(true);
    const trail = await db.select().from(schema.activityLog)
      .where(and(eq(schema.activityLog.entityType, 'task'), inArray(schema.activityLog.entityId, overdue), eq(schema.activityLog.action, 'updated')));
    expect(new Set(trail.map((a) => a.entityId)).size).toBe(4);
    for (const row of trail) expect(row).toMatchObject({ actorId: ws.users.member!.userId, actorType: 'user', via: ASSISTANT_CLIENT_LABEL });
    const [comment] = await db.select().from(schema.comments).where(eq(schema.comments.taskId, overdue[0]!));
    expect(comment).toMatchObject({ authorId: ws.users.member!.userId, via: ASSISTANT_CLIENT_LABEL });
    // Their own assistant's changes are theirs: no notification about them (R19).
    await drainOutbox();
    const notificationsAfter = (await db.select().from(schema.notifications).where(eq(schema.notifications.userId, ws.users.member!.userId))).length;
    expect(notificationsAfter).toBe(notificationsBefore);
    // What a person does themselves is not "via" anything.
    await owner.post(`/tasks/${overdue[1]}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Thanks' }] }] } });
    const ownComment = (await db.select().from(schema.comments).where(eq(schema.comments.taskId, overdue[1]!)))[0];
    expect(ownComment?.via).toBeNull();

    // The answer and the title, as rows (KTD8); the cheap model named it (R21).
    const detail = await json(as('member').get(`/assistant/conversations/${body.conversation.id}`));
    expect(detail.conversation.title).toBe('Overdue tasks moved');
    expect(detail.messages.map((m: any) => [m.role, m.status])).toEqual([['user', 'sent'], ['assistant', 'sent']]);
    expect(detail.messages[1].text).toContain('Moved the four overdue tasks');
  });

  it('spends only a Claude credential: a Codex one in the chain is passed over', async () => {
    await clearQueue();
    const { db } = getDb();
    // Codex as the workspace primary, Claude as the fallback.
    await db.update(schema.agentCredentials).set({ slot: 'fallback' }).where(eq(schema.agentCredentials.provider, 'anthropic'));
    const codex = await addCredential(users, { provider: 'openai', label: 'Codex', secret: 'sk-openai-assistant-test-key', slot: 'primary' });
    try {
      const seen = playing(async () => 'Hello.');
      await json(as('member').post('/assistant/conversations', { text: 'Hi' }));
      await runNextTurn();
      expect(seen).toHaveLength(1);
      expect(seen[0]!.credential).toMatchObject({ provider: 'anthropic', kind: 'api_key', secret: 'sk-ant-assistant-primary-key' });
    } finally {
      await db.delete(schema.agentCredentials).where(eq(schema.agentCredentials.id, codex.id));
      await db.update(schema.agentCredentials).set({ slot: 'primary' }).where(eq(schema.agentCredentials.provider, 'anthropic'));
    }
  });

  it('AE2: carries the page the person is on, so "here" is the record they opened', async () => {
    await clearQueue();
    const seen = playing(async (input, mcp) => {
      // What a model reads from the context block: the page's record id.
      const taskId = /Page: task .*\(id ([^)]+)\)/.exec(input.prompt)![1]!;
      const startedAt = new Date(Date.now() - 86_400_000).toISOString();
      await mcp.callTool({ name: 'log_time', arguments: { taskId, durationSeconds: 7200, startedAt } });
      return 'Logged 2 hours on AST-1 for yesterday.';
    });
    const body = await json(as('member').post('/assistant/conversations', {
      text: 'log 2 hours here for yesterday', page: { entityType: 'task', entityId: ws.taskId, label: 'AST-1 Fix the flaky login test' },
    }));
    await runNextTurn();
    expect(seen[0]!.prompt).toContain('Page: task "AST-1 Fix the flaky login test" (id ');
    const entries = await getDb().db.select().from(schema.timeEntries).where(eq(schema.timeEntries.taskId, ws.taskId));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ userId: ws.users.member!.userId, durationSeconds: 7200 });
    expect((await loadRun(body.runId)).status).toBe('succeeded');
  });

  it('carries a list with its filters, so "these" are the records it shows', async () => {
    await clearQueue();
    const seen = playing(async () => 'Two of them.');
    const page = {
      view: 'project_tasks', layout: 'board', project: { id: ws.projectId, label: 'AST Assistant' },
      filters: [{ name: 'priority', value: 'High', key: 'high' }],
    };
    const body = await json(as('member').post('/assistant/conversations', { text: 'How many of these are there?', page }));
    await runNextTurn();
    expect(seen[0]!.prompt).toContain(`Page: task list of project "AST Assistant" (id ${ws.projectId}), shown as board\nFilters on it: priority "High" (high)\n`);
    const detail = await json(as('member').get(`/assistant/conversations/${body.conversation.id}`));
    expect(detail.messages[0].page).toEqual(page);
  });

  it('reads what the person reads: the redaction of pasted secrets is for agent runs only (ORD-74)', async () => {
    await clearQueue();
    const password = ['Fake', '-Pass-', '7781xq'].join('');
    const task = await json(as('owner').post('/tasks', {
      projectId: ws.projectId, title: 'Staging access', statusId: ws.todoStatusId,
      description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Staging login is admin, password: ' }, { type: 'text', text: password, marks: [{ type: 'code' }] }] }] },
    }));
    let read = '';
    playing(async (_input, mcp) => {
      read = textOf(await mcp.callTool({ name: 'get_task', arguments: { taskId: task.id } }));
      return 'The staging password is on the task.';
    });
    await json(as('member').post('/assistant/conversations', { text: 'What is the staging login?' }));
    await runNextTurn();
    // The turn's token is the person's own ("as you"), not a run's: what they would read in ordi.
    expect(read).toContain(password);
    expect(read).not.toContain('[secret removed');
  });

  it('AE5: reaches only what the person reaches – finance is forbidden to a Member', async () => {
    await clearQueue();
    let answer: any = null;
    playing(async (_input, mcp) => {
      answer = await mcp.callTool({ name: 'get_receivables_aging', arguments: {} });
      return 'You have no access to finance, so I cannot show receivables.';
    });
    await json(as('member').post('/assistant/conversations', { text: 'What does receivables aging look like?' }));
    await runNextTurn();
    expect(answer.isError).toBe(true);
    expect(textOf(answer)).toMatch(/forbidden|finance\.read/i);
    expect(textOf(answer)).not.toMatch(/\d+\.\d{2}/);
  });

  it('AE3: an irreversible call waits as a card; declining tells the assistant in the next turn', async () => {
    await clearQueue();
    let proposed: any = null;
    playing(async (_input, mcp) => {
      proposed = JSON.parse(textOf(await mcp.callTool({ name: 'send_invoice', arguments: { invoiceId } })));
      return 'Sending INV-0042 waits for your approval.';
    });
    const before = (await json(as('owner').get('/inbox/count'))).proposals;
    const body = await json(as('owner').post('/assistant/conversations', { text: 'Send invoice INV-0042' }));
    await runNextTurn();

    // Nothing sent; one proposal waiting on the person, in the panel and the Inbox.
    expect(proposed).toMatchObject({ proposed: true, waitingOn: 'Owner' });
    const { db } = getDb();
    const [invoice] = await db.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
    expect(invoice!.status).toBe('draft');
    const detail = await json(as('owner').get(`/assistant/conversations/${body.conversation.id}`));
    expect(detail.proposals).toHaveLength(1);
    expect(detail.proposals[0]).toMatchObject({ status: 'pending', tool: 'send_invoice', canDecide: true, agent: { name: ASSISTANT_CLIENT_LABEL }, subject: 'conversation' });
    expect(detail.proposals[0].summary).toContain('INV-0042');
    expect((await json(as('owner').get('/inbox/count'))).proposals).toBe(before + 1);

    // The decision becomes the conversation's next turn (R5).
    const seen = playing(async () => 'Understood, I left INV-0042 unsent.');
    const declined = await as('owner').post(`/agent-proposals/${proposed.proposalId}/decline`, { reason: 'Wait for the corrected address' });
    expect(declined.status).toBe(200);
    const after = await json(as('owner').get(`/assistant/conversations/${body.conversation.id}`));
    const notice = after.messages.find((m: any) => m.role === 'notice');
    expect(notice).toMatchObject({ status: 'sent', meta: { proposalId: proposed.proposalId, status: 'declined', decidedIn: 'app' } });
    expect(after.conversation.activeRun).toBeTruthy();
    await runNextTurn();
    expect(seen[0]!.prompt).toContain('ordi: Owner declined your proposal');
    expect(seen[0]!.prompt).toContain('Their reason: Wait for the corrected address');
    // It resumes the session the first turn left.
    expect(seen[0]!.resume).toBe((await loadRun(body.runId)).sessionId);
  });

  it('AE3: approving runs the call as the approver, and the assistant hears the result', async () => {
    await clearQueue();
    let proposed: any = null;
    playing(async (_input, mcp) => {
      proposed = JSON.parse(textOf(await mcp.callTool({ name: 'update_task', arguments: { taskId: ws.taskId, title: 'Fix the flaky login test on CI' } })));
      return 'Renaming AST-1 waits for your approval.';
    });
    const body = await json(as('owner').post('/assistant/conversations', { text: 'Rename AST-1 to "Fix the flaky login test on CI"' }));
    await runNextTurn();
    expect(proposed.proposed).toBe(true);

    const seen = playing(async () => 'Done: AST-1 is renamed.');
    const approved = await json(as('owner').post(`/agent-proposals/${proposed.proposalId}/approve`, {}));
    expect(approved.status).toBe('approved');
    const [task] = await getDb().db.select({ title: schema.tasks.title }).from(schema.tasks).where(eq(schema.tasks.id, ws.taskId));
    expect(task!.title).toBe('Fix the flaky login test on CI');
    await runNextTurn();
    expect(seen[0]!.prompt).toContain('ordi: Owner approved your proposal');
    expect(seen[0]!.prompt).toContain('and it ran as them');
    const detail = await json(as('owner').get(`/assistant/conversations/${body.conversation.id}`));
    expect(detail.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'notice', 'assistant']);
  });
});

describe('the conversation', () => {
  it('queues a message sent while a turn runs, and the end of that turn sends it (R11)', async () => {
    await clearQueue();
    const seen = playing(async () => 'Answered.');
    const first = await json(as('member').post('/assistant/conversations', { text: 'First question' }));
    const second = await json(as('member').post(`/assistant/conversations/${first.conversation.id}/messages`, { text: 'And another thing' }));
    expect(second).toMatchObject({ queued: true, runId: null, message: { status: 'queued' } });
    const third = await json(as('member').post(`/assistant/conversations/${first.conversation.id}/messages`, { text: 'And a third' }));
    expect(third.queued).toBe(true);

    await runNextTurn();
    // The waiting messages went into the next turn, together and in order.
    const next = await runNextTurn();
    expect(seen[1]!.prompt).toMatch(/And another thing\n\nAnd a third$/);
    const detail = await json(as('member').get(`/assistant/conversations/${first.conversation.id}`));
    expect(detail.messages.filter((m: any) => m.runId === next && m.role === 'user').map((m: any) => m.text)).toEqual(['And another thing', 'And a third']);
  });

  it('Stop cancels the turn and drops what waited for the next one', async () => {
    await clearQueue();
    const first = await json(as('member').post('/assistant/conversations', { text: 'Do a long thing' }));
    await json(as('member').post(`/assistant/conversations/${first.conversation.id}/messages`, { text: 'Then this' }));
    const stopped = await as('member').post(`/assistant/conversations/${first.conversation.id}/stop`, {});
    expect(stopped.status).toBe(200);
    expect((await loadRun(first.runId)).status).toBe('cancelled');
    const detail = await json(as('member').get(`/assistant/conversations/${first.conversation.id}`));
    expect(detail.messages.map((m: any) => [m.role, m.status])).toEqual([['user', 'sent'], ['user', 'cancelled'], ['assistant', 'cancelled']]);
    expect(detail.conversation.activeRun).toBeNull();

    // A running turn gets the cancel request its worker polls for.
    const again = await json(as('member').post(`/assistant/conversations/${first.conversation.id}/messages`, { text: 'Try again' }));
    const [claimed] = await claimRuns('assistant-test-worker', 1, SUPPORTED_RUN_SUBJECTS);
    expect(claimed!.id).toBe(again.runId);
    await startRun(claimed!.id);
    await as('member').post(`/assistant/conversations/${first.conversation.id}/stop`, {});
    expect(await cancelRequested(again.runId)).toBe(true);
  });

  it('says what its owner has not seen: a new answer until they open it, and an approval until it is decided', async () => {
    await clearQueue();
    const listed = async (id: string) => (await json(as('owner').get('/assistant/conversations'))).data.find((c: any) => c.id === id);
    let proposalId = '';
    playing(async (_input, mcp) => {
      proposalId = JSON.parse(textOf(await mcp.callTool({ name: 'update_task', arguments: { taskId: ws.taskId, title: 'A new name' } }))).proposalId;
      return 'It waits for your approval.';
    });
    const { conversation: { id } } = await json(as('owner').post('/assistant/conversations', { text: 'Rename AST-1' }));
    // Their own message is no news to them.
    expect(await listed(id)).toMatchObject({ unread: false, pendingApprovals: 0, activeRun: { status: 'queued' } });
    await runNextTurn();
    expect(await listed(id)).toMatchObject({ unread: true, pendingApprovals: 1, activeRun: null });

    const lastAnswer = async () => (await json(as('owner').get(`/assistant/conversations/${id}`))).messages.filter((m: any) => m.role === 'assistant').at(-1).id as string;
    const first = await lastAnswer();
    expect((await as('admin').post(`/assistant/conversations/${id}/read`, { upTo: first })).status).toBe(404);
    expect(await json(as('owner').post(`/assistant/conversations/${id}/read`, { upTo: first }))).toMatchObject({ unread: false, pendingApprovals: 1 });
    playing(async () => 'Fine, it keeps its name.');
    await as('owner').post(`/agent-proposals/${proposalId}/decline`, {});
    expect(await listed(id)).toMatchObject({ unread: false, pendingApprovals: 0 });
    await runNextTurn();
    expect(await listed(id)).toMatchObject({ unread: true });
    // The answer on screen a moment ago is not this one: read up to there, the new one is still news.
    expect(await json(as('owner').post(`/assistant/conversations/${id}/read`, { upTo: first }))).toMatchObject({ unread: true });
    expect(await json(as('owner').post(`/assistant/conversations/${id}/read`, { upTo: await lastAnswer() }))).toMatchObject({ unread: false });
    expect(await json(as('owner').post(`/assistant/conversations/${id}/read`, { upTo: first }))).toMatchObject({ unread: false });
  });

  it('is its owner\'s alone: nobody else reads, writes or streams it, whatever their role', async () => {
    await clearQueue();
    const mine = await json(as('member').post('/assistant/conversations', { text: 'Something private' }));
    const id = mine.conversation.id;
    for (const key of ['owner', 'admin']) {
      expect((await as(key).get(`/assistant/conversations/${id}`)).status, key).toBe(404);
      expect((await as(key).post(`/assistant/conversations/${id}/messages`, { text: 'Hi' })).status, key).toBe(404);
      expect((await as(key).post(`/assistant/conversations/${id}/stop`, {})).status, key).toBe(404);
      expect((await as(key).patch(`/assistant/conversations/${id}`, { archived: true })).status, key).toBe(404);
      expect((await as(key).get(`/assistant/conversations/${id}/runs/${mine.runId}/events`)).status, key).toBe(404);
      expect((await json(as(key).get('/assistant/conversations'))).data.map((c: any) => c.id), key).not.toContain(id);
    }
    // The run's own routes do not open it either: it belongs to no project.
    expect((await as('owner').get(`/agent-runs/${mine.runId}`)).status).toBe(404);
    // Its live log streams to the owner only (KTD8).
    const frames: SSEMessage[] = [];
    const unsubscribe = broadcaster.subscribe((m) => { if (m.event === 'agent.run_event') frames.push(m); });
    await recordRunEvent(mine.runId, 'assistant', { text: 'Thinking…', toolUses: [] });
    unsubscribe();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ userScope: [ws.users.member!.userId] });
    expect(frames[0]!.projectScope).toBeUndefined();
    expect((await json(as('member').get(`/assistant/conversations/${id}/runs/${mine.runId}/events`))).data.at(-1)).toMatchObject({ type: 'assistant' });
  });

  it('can be renamed and archived; archived ones leave the list until a new message brings them back', async () => {
    await clearQueue();
    const mine = await json(as('member').post('/assistant/conversations', { text: 'To be archived' }));
    const id = mine.conversation.id;
    await as('member').post(`/assistant/conversations/${id}/stop`, {});
    expect((await json(as('member').patch(`/assistant/conversations/${id}`, { title: 'My name for it' }))).title).toBe('My name for it');
    expect((await json(as('member').patch(`/assistant/conversations/${id}`, { archived: true }))).archived).toBe(true);
    expect((await json(as('member').get('/assistant/conversations'))).data.map((c: any) => c.id)).not.toContain(id);
    expect((await json(as('member').get('/assistant/conversations?archived=1'))).data.map((c: any) => c.id)).toContain(id);
    await as('member').post(`/assistant/conversations/${id}/messages`, { text: 'Back again' });
    expect((await json(as('member').get('/assistant/conversations'))).data.map((c: any) => c.id)).toContain(id);
  });

  it('rebuilds a lost session from the stored messages', async () => {
    await clearQueue();
    playing(async () => 'The newsletter is due Friday.');
    const first = await json(as('member').post('/assistant/conversations', { text: 'When is the newsletter due?' }));
    await runNextTurn();
    // The next turn's session is not on this worker any more.
    const seen = playing(async () => 'Moved it to Monday.', { sessionLost: true });
    await json(as('member').post(`/assistant/conversations/${first.conversation.id}/messages`, { text: 'Move it to Monday' }));
    await runNextTurn();
    expect(seen).toHaveLength(2);
    expect(seen[0]!.resume).toBeTruthy();
    expect(seen[1]!.resume).toBeNull();
    const rebuilt = seen[1]!.prompt;
    expect(rebuilt).toContain('<conversation_so_far>\nMember: When is the newsletter due?\n\nYou: The newsletter is due Friday.\n</conversation_so_far>');
    expect(rebuilt.endsWith('Move it to Monday')).toBe(true);
    expect(rebuilt).not.toMatch(/conversation_so_far>[\s\S]*Move it to Monday[\s\S]*<\/conversation_so_far/);
  });
});

describe('several conversations at once (plan 2026-12-24-003, U6)', () => {
  const states = async (key: string, ids: string[]) => {
    const list = (await json(as(key).get('/assistant/conversations'))).data as any[];
    return ids.map((id) => list.find((c) => c.id === id)?.activeRun?.status ?? null);
  };

  const lastSaid = async (id: string) => (await json(as('member').get(`/assistant/conversations/${id}`))).messages.at(-1).text as string;

  it('two of one person run side by side; a third waits its turn, and somebody else is not held up by it', async () => {
    await clearQueue();
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    playing(async (input) => {
      const said = input.prompt.split('\n\n').at(-1)!;
      started.push(said);
      await new Promise<void>((resolve) => finish.set(said, resolve));
      return `Done: ${said}`;
    });
    const savedConcurrency = env.agentWorkerConcurrency;
    env.agentWorkerConcurrency = 4;
    try {
      const ids: string[] = [];
      for (const text of ['one', 'two', 'three']) ids.push((await json(as('member').post('/assistant/conversations', { text }))).conversation.id);
      const other = (await json(as('manager').post('/assistant/conversations', { text: 'theirs' }))).conversation.id;
      expect(await pollOnce(localRunBackend)).toBe(3);
      await expect.poll(() => [...started].sort(), { timeout: 10_000 }).toEqual(['one', 'theirs', 'two']);
      expect(await states('member', ids)).toEqual(['running', 'running', 'queued']);
      expect(await states('manager', [other])).toEqual(['running']);

      // They end in any order, each with its own answer, and the third takes the place.
      finish.get('two')!();
      await expect.poll(() => states('member', ids), { timeout: 10_000 }).toEqual(['running', null, 'queued']);
      await expect.poll(() => lastSaid(ids[1]!), { timeout: 10_000 }).toBe('Done: two');
      await expect.poll(() => inFlightRunIds().length, { timeout: 10_000 }).toBe(2);
      expect(await pollOnce(localRunBackend)).toBe(1);
      await expect.poll(() => started.at(-1), { timeout: 10_000 }).toBe('three');
      for (const said of ['one', 'three', 'theirs']) finish.get(said)!();
      await expect.poll(() => states('member', ids), { timeout: 10_000 }).toEqual([null, null, null]);
      await expect.poll(() => lastSaid(ids[0]!), { timeout: 10_000 }).toBe('Done: one');
    } finally {
      env.agentWorkerConcurrency = savedConcurrency;
      for (const end of finish.values()) end();
      await expect.poll(() => inFlightRunIds().length, { timeout: 10_000 }).toBe(0);
    }
  });

  it('a full worker leaves a turn queued, and takes it when a place is free', async () => {
    await clearQueue();
    let finish = () => {};
    playing(async () => { await new Promise<void>((resolve) => { finish = resolve; }); return 'Done.'; });
    const savedConcurrency = env.agentWorkerConcurrency;
    env.agentWorkerConcurrency = 1;
    try {
      const a = (await json(as('member').post('/assistant/conversations', { text: 'first' }))).conversation.id;
      const b = (await json(as('member').post('/assistant/conversations', { text: 'second' }))).conversation.id;
      expect(await pollOnce(localRunBackend)).toBe(1);
      await expect.poll(() => states('member', [a, b]), { timeout: 10_000 }).toEqual(['running', 'queued']);
      expect(await pollOnce(localRunBackend)).toBe(0);
      await expect.poll(async () => { finish(); return inFlightRunIds().length; }, { timeout: 10_000 }).toBe(0);
      expect(await pollOnce(localRunBackend)).toBe(1);
      await expect.poll(() => states('member', [a, b]), { timeout: 10_000 }).toEqual([null, 'running']);
    } finally {
      env.agentWorkerConcurrency = savedConcurrency;
      await expect.poll(async () => { finish(); return inFlightRunIds().length; }, { timeout: 10_000 }).toBe(0);
    }
  });

  it('says that the last answer failed, until the conversation goes on', async () => {
    await clearQueue();
    playing(async () => { throw new Error('The model went away'); });
    const { conversation: { id } } = await json(as('member').post('/assistant/conversations', { text: 'Try this' }));
    const listed = async () => (await json(as('member').get('/assistant/conversations'))).data.find((c: any) => c.id === id);
    expect(await listed()).toMatchObject({ failed: false });
    await runNextTurn();
    expect(await listed()).toMatchObject({ failed: true, unread: true, activeRun: null });
    restoreAdapter?.();
    playing(async () => 'It worked.');
    await as('member').post(`/assistant/conversations/${id}/messages`, { text: 'Again' });
    expect(await listed()).toMatchObject({ failed: false, activeRun: { status: 'queued' } });
    await runNextTurn();
    expect(await listed()).toMatchObject({ failed: false, unread: true });
  });
});

describe('searching the conversations (plan 2026-12-24-003, U6)', () => {
  const made: Record<string, string> = {};
  const messageIds: Record<string, string> = {};
  const search = async (key: string, q: string) => (await json(as(key).get(`/assistant/conversations/search?q=${encodeURIComponent(q)}`))).data as any[];
  const found = async (q: string, key = 'member') => (await search(key, q)).map((c) => Object.keys(made).find((name) => made[name] === c.id) ?? c.id);

  beforeAll(async () => {
    const { db } = getDb();
    let minute = 0;
    const add = async (name: string, key: string, title: string, said: Array<[role: string, text: string]>, over: Record<string, unknown> = {}) => {
      const id = ulid();
      made[name] = id;
      minute += 1;
      const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 10, minute, n));
      await db.insert(schema.assistantConversations).values({ id, ownerId: users[key]!.userId, title, lastMessageAt: at(59), readAt: at(59), ...over });
      for (const [i, [role, text]] of said.entries()) {
        const messageId = ulid();
        messageIds[`${name}.${i}`] = messageId;
        await db.insert(schema.assistantMessages).values({ id: messageId, conversationId: id, role, text, createdAt: at(i) });
      }
    };
    await add('invoice', 'member', 'Рахунки за листопад', [
      ['user', 'Скільки нам винен Zebrafish?'],
      ['assistant', 'Прострочений рахунок [INV-0077](https://ordi.example/invoices/walrus-id) для **Zebrafish** Studio на 1 200 USD.\n\nНагадати їм?'],
    ]);
    await add('archived', 'member', 'Pricing of the retainer', [['user', 'What did we agree with Zebrafish in October?']], { archivedAt: new Date() });
    await add('percent', 'member', 'Discount', [['user', 'Give them 15% off, code spring_sale']]);
    await add('notice', 'member', 'Something else', [['notice', 'Declined: Zebrafish reminder']]);
    await add('text', 'member', 'Draft', [['user', 'A post about Zebrafish']], { kind: 'text' });
    await add('others', 'manager', 'Zebrafish and me', [['user', 'Zebrafish salary talk']]);
  });

  it('finds titles and messages, archived ones too and marked, the newest first, with the passage', async () => {
    const list = await search('member', 'zebrafish');
    expect(list.map((c) => c.id)).toEqual([made.archived, made.invoice]);
    expect(list[0]).toMatchObject({ archived: true, title: 'Pricing of the retainer', match: { messageId: messageIds['archived.0'], snippet: 'What did we agree with Zebrafish in October?' } });
    // The latest message that says it, without the Markdown.
    expect(list[1]).toMatchObject({ archived: false, match: { messageId: messageIds['invoice.1'], snippet: 'Прострочений рахунок INV-0077 для Zebrafish Studio на 1 200 USD. Нагадати їм?' } });
    // By its title alone: there is no passage to show.
    expect(await search('member', 'retainer')).toMatchObject([{ id: made.archived, match: null }]);
  });

  it('reads Ukrainian in any case, and takes % and _ as they are', async () => {
    expect(await found('ПРОСТРОЧЕНИЙ РАХУНОК')).toEqual(['invoice']);
    expect(await found('рахунки за')).toEqual(['invoice']);
    expect(await found('15%')).toEqual(['percent']);
    expect(await found('spring_sale')).toEqual(['percent']);
    expect(await found('spring%sale')).toEqual([]);
    expect(await found('springXsale')).toEqual([]);
    expect(await found('spring\\_sale')).toEqual([]);
    expect(await found('Zebrafish Studio')).toEqual(['invoice']);
    // An address behind a link is not what the answer says.
    expect(await found('walrus-id')).toEqual([]);
  });

  it('never finds somebody else\'s, whatever the role, and is not open to a token', async () => {
    expect(await found('zebrafish', 'manager')).toEqual(['others']);
    for (const key of ['owner', 'admin']) expect(await found('zebrafish', key), key).toEqual([]);
    expect((await as('guest').get('/assistant/conversations/search?q=zebrafish')).status).toBe(403);
    const { token } = await json(as('member').post('/auth/tokens', { name: 'reader', scopes: ['assistant.use'] }));
    const res = await app.request('/api/v1/assistant/conversations/search?q=zebrafish', { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(403);
  });

  it('asks for at least two characters', async () => {
    expect((await as('member').get('/assistant/conversations/search?q=%20z%20')).status).toBe(400);
    expect((await as('member').get('/assistant/conversations/search')).status).toBe(400);
  });

  it('is told to run again by what changes its results, not by reading or stopping', async () => {
    await clearQueue();
    playing(async () => 'A penguin.');
    const frames: any[] = [];
    const unsubscribe = broadcaster.subscribe((m) => { if (m.event === 'assistant.conversation') frames.push(m.data); });
    const during = async (act: () => Promise<unknown>) => { frames.length = 0; await act(); return frames.map((f) => Boolean(f.stateOnly)); };
    let id = '';
    try {
      expect(await during(async () => { id = (await json(as('member').post('/assistant/conversations', { text: 'Which bird?' }))).conversation.id; })).toEqual([false]);
      expect(await during(runNextTurn)).toContain(false);
      const answer = (await json(as('member').get(`/assistant/conversations/${id}`))).messages.at(-1).id;
      expect(await during(async () => as('member').post(`/assistant/conversations/${id}/read`, { upTo: answer }))).toEqual([true]);
      expect(await during(async () => as('member').post(`/assistant/conversations/${id}/stop`, {}))).toEqual([true]);
      expect(await during(async () => as('member').patch(`/assistant/conversations/${id}`, { title: 'Birds' }))).toEqual([false]);
      expect(await during(async () => as('member').patch(`/assistant/conversations/${id}`, { archived: true }))).toEqual([false]);
    } finally {
      unsubscribe();
    }
  });

  it('restores an archived one', async () => {
    expect((await json(as('member').patch(`/assistant/conversations/${made.archived}`, { archived: false }))).archived).toBe(false);
    expect((await search('member', 'retainer'))[0]).toMatchObject({ archived: false });
  });
});

describe('privacy of what a conversation proposes (ORD-47 review)', () => {
  it('only its person decides or reads it, from a signed-in session: an admin with agents.manage gets 404', async () => {
    await clearQueue();
    let proposed: any = null;
    playing(async (_input, mcp) => {
      proposed = JSON.parse(textOf(await mcp.callTool({ name: 'send_invoice', arguments: { invoiceId } })));
      return 'It waits for your approval.';
    });
    const mine = await json(as('member').post('/assistant/conversations', { text: 'Send invoice INV-0042' }));
    await runNextTurn();
    expect(proposed.proposed).toBe(true);
    const id = proposed.proposalId as string;

    expect((await json(as('admin').get('/me'))).permissions).toContain('agents.manage');
    expect((await as('admin').get(`/agent-proposals/${id}`)).status).toBe(404);
    expect((await as('admin').post(`/agent-proposals/${id}/approve`, {})).status).toBe(404);
    expect((await as('admin').post(`/agent-proposals/${id}/decline`, { reason: 'No' })).status).toBe(404);
    expect((await json(as('admin').get('/inbox'))).proposals.map((p: any) => p.id)).not.toContain(id);

    // A token of the person's own does not open it either.
    const created = await json(as('member').post('/auth/tokens', { name: 'script', scopes: ['projects.read', 'assistant.use'] }));
    const viaToken = (path: string) => app.request(`/api/v1${path}`, { headers: { Authorization: `Bearer ${created.token}` } });
    expect((await viaToken(`/agent-proposals/${id}`)).status).toBe(404);
    expect((await viaToken('/assistant/conversations')).status).toBe(403);
    expect((await viaToken(`/assistant/conversations/${mine.conversation.id}`)).status).toBe(403);
    expect((await viaToken(`/assistant/conversations/${mine.conversation.id}/runs/${mine.runId}/events`)).status).toBe(403);

    // The person declines; the reason stays in the conversation, out of the audit trail.
    playing(async () => 'Left it unsent.');
    expect((await as('member').post(`/agent-proposals/${id}/decline`, { reason: 'The address is wrong' })).status).toBe(200);
    const trail = await getDb().db.select().from(schema.activityLog).where(eq(schema.activityLog.entityId, id));
    expect(trail.map((a) => a.action)).toContain('declined');
    expect(JSON.stringify(trail)).not.toContain('The address is wrong');
    const detail = await json(as('member').get(`/assistant/conversations/${mine.conversation.id}`));
    expect(detail.messages.find((m: any) => m.role === 'notice').text).toContain('The address is wrong');
    await runNextTurn();
  });
});

describe('a turn that starts by itself (ORD-47 review)', () => {
  it('passes the same checks as a sent one: past the limit, the decision waits and the conversation says why', async () => {
    await clearQueue();
    // HR has the assistant; its turns this month are counted from here.
    let proposed: any = null;
    playing(async (_input, mcp) => {
      proposed = JSON.parse(textOf(await mcp.callTool({ name: 'update_task', arguments: { taskId: ws.taskId, title: 'Renamed by HR' } })));
      return 'Renaming waits for your approval.';
    });
    await addProjectMemberOnce('hr');
    const mine = await json(as('hr').post('/assistant/conversations', { text: 'Rename AST-1' }));
    await runNextTurn();
    expect(proposed.proposed).toBe(true);
    const used = (await json(as('hr').get('/assistant'))).usage.turns as number;
    await setSettings({ monthlyTurnLimit: used });
    try {
      const declined = await as('hr').post(`/agent-proposals/${proposed.proposalId}/decline`, {});
      expect(declined.status).toBe(200);
      const detail = await json(as('hr').get(`/assistant/conversations/${mine.conversation.id}`));
      expect(detail.conversation.activeRun).toBeNull();
      const notices = detail.messages.filter((m: any) => m.role === 'notice');
      // The decision is kept for the next turn the person starts; ordi says why none started now.
      expect(notices).toEqual([
        expect.objectContaining({ status: 'queued', meta: { proposalId: proposed.proposalId, status: 'declined', decidedIn: 'app' } }),
        expect.objectContaining({ status: 'sent', meta: { kind: 'not_started', reason: 'turn_limit', limit: used } }),
      ]);
      expect(notices[1].text).toContain(`${used} assistant turns for this month`);
    } finally {
      await setSettings({ monthlyTurnLimit: null });
    }
    // Under the limit again, the next message carries the decision with it.
    const seen = playing(async () => 'Understood.');
    await as('hr').post(`/assistant/conversations/${mine.conversation.id}/messages`, { text: 'Go on' });
    await runNextTurn();
    expect(seen[0]!.prompt).toMatch(/ordi: HR declined your proposal[\s\S]*Go on$/);
    expect(seen[0]!.prompt).not.toContain('was not started');
  });

  it('without assistant.use any more, the next turn does not start by itself', async () => {
    await clearQueue();
    const { db } = getDb();
    playing(async () => 'First answer.');
    const mine = await json(as('finance').post('/assistant/conversations', { text: 'First' }));
    await json(as('finance').post(`/assistant/conversations/${mine.conversation.id}/messages`, { text: 'Second, queued' }));
    const [finance] = await db.select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, ws.users.finance!.userId));
    await db.delete(schema.rolePermissions).where(and(eq(schema.rolePermissions.roleId, finance!.roleId), eq(schema.rolePermissions.permission, 'assistant.use')));
    try {
      await runNextTurn();
      const after = await db.select().from(schema.assistantMessages).where(eq(schema.assistantMessages.conversationId, mine.conversation.id));
      expect(after.find((m) => m.text === 'Second, queued')?.status).toBe('queued');
      expect(after.find((m) => (m.meta as any)?.kind === 'not_started')?.meta).toMatchObject({ reason: 'no_permission' });
      expect(await db.select().from(schema.agentRuns).where(and(eq(schema.agentRuns.conversationId, mine.conversation.id), inArray(schema.agentRuns.status, ['queued', 'running'])))).toEqual([]);
    } finally {
      await db.insert(schema.rolePermissions).values({ roleId: finance!.roleId, permission: 'assistant.use' }).onConflictDoNothing();
    }
  });
});

describe('spend', () => {
  it('AE11: refuses the turn past the monthly limit, naming it, and the card shows usage by person', async () => {
    await clearQueue();
    await setSettings({ monthlyTurnLimit: 2 });
    playing(async () => 'Sure.');
    const sales = as('sales');
    const first = await json(sales.post('/assistant/conversations', { text: 'One' }));
    await runNextTurn();
    await sales.post(`/assistant/conversations/${first.conversation.id}/messages`, { text: 'Two' });
    await runNextTurn();
    const refused = await sales.post(`/assistant/conversations/${first.conversation.id}/messages`, { text: 'Three' });
    expect(refused.status).toBe(422);
    const { error } = await json(refused);
    expect(error.message).toContain('2 assistant turns for this month');
    expect(error.details).toMatchObject({ reason: 'turn_limit', limit: 2, used: 2 });
    expect((await json(sales.get('/assistant'))).refusal).toMatchObject({ reason: 'turn_limit' });

    const card = await json(as('owner').get('/assistant/settings'));
    expect(card.settings).toMatchObject({ enabled: true, monthlyTurnLimit: 2 });
    expect(card.credentialKind).toBe('api_key');
    const salesUsage = card.usage.find((u: any) => u.userId === ws.users.sales!.userId);
    expect(salesUsage).toMatchObject({ name: 'Sales', turns: 2 });
    expect(salesUsage.costUsd).toBeCloseTo(0.04);
    // Everyone else's is beside it.
    expect(card.usage.some((u: any) => u.userId === ws.users.member!.userId)).toBe(true);
    expect((await as('member').get('/assistant/settings')).status).toBe(403);
    await setSettings({ monthlyTurnLimit: null });
  });

  it('refuses a stale settings save', async () => {
    const card = await json(as('owner').get('/assistant/settings'));
    expect((await as('owner').patch('/assistant/settings', { enabled: false, version: card.settings.version - 1 })).status).toBe(409);
  });
});
