/**
 * Dispatch and the run lifecycle (plan 2026-09-05-001, R12-R16, R25-R35,
 * R47, R50, R51): an assignment queues a run through the outbox, one active
 * run per task, the worker drives an injected runtime and git runner end to
 * end (token, prompt, mcpServers via the gateway, publish, comment, status,
 * revoke), needs_input and rate limits with a fallback credential, cancel,
 * follow-ups from comments, secret scrubbing and stale-run recovery.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { getDb, schema, eq, and, desc } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import {
  setupWorkspace, createAgent, addProjectMember, addCredential, drainOutbox, runsForTask, eventsForRun, type Workspace,
} from './agents-helpers';
import { setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { setGitRunner, agentBranchHandle, checkoutDir, harnessDir, legacyCheckoutDir, taskAgentDir, taskDir, type GitRunner } from '../domains/agents/workspace';
import { executeRun, pruneSessions, setWorkerTestHooks } from '../workers/agent-runs';
import { PASTED_SECRET_MARKER } from '../domains/agents/pasted-secrets';
import { completionStatus, agentActor, localRunBackend, toClaimedRun, listWorkers } from '../domains/agents/run-service';
import { createHttpRunBackend } from '../domains/agents/run-backend-http';
import { app } from './helpers';
import { claimRuns, requeueStaleRuns, listRuns, cancelRun, queueRun } from '../domains/agents/runs';
import { env } from '../env';
import { decrypt } from '../lib/crypto';
import { saveRotatedCredential } from '../domains/agents/credentials';

let ws: Workspace;
let agentId: string;
let primaryId: string;
let restoreAdapter: (() => void) | null = null;

const usage: RuntimeUsage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.01, turns: 2, durationMs: 100 };

function adapter(run: (input: RuntimeRunInput) => Promise<RuntimeOutcome>, slug: string | null = null): RuntimeAdapter {
  return {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => slug,
    run,
  };
}

const done = (report: Partial<NonNullable<RuntimeOutcome['report']>> = {}): RuntimeOutcome => ({
  status: 'succeeded', sessionId: 'sess-42', message: 'Done', error: null, usage, retryAt: null,
  report: { status: 'done', summary: 'Fixed the retry logic and added a test.', verification: null, risks: null, prUrl: null, branch: null, question: null, ...report },
});

/** What the fake branch points at when it is pushed. */
const HEAD_SHA = 'f'.repeat(40);

/** A git runner that records calls and pretends there is one commit ahead. */
function fakeGit(log: string[][] = []): GitRunner {
  return async (args, opts) => {
    log.push(args);
    if (args[0] === 'clone') { await mkdir(args[args.length - 1]!, { recursive: true }); return { stdout: '', stderr: '' }; }
    if (args[0] === 'ls-remote') return { stdout: '', stderr: '' };
    if (args[0] === 'status') return { stdout: '', stderr: '' };
    if (args[0] === 'rev-list') return { stdout: '1\n', stderr: '' };
    if (args[0] === 'rev-parse' && args.length === 2) return { stdout: `${HEAD_SHA}\n`, stderr: '' };
    if (args[0] === 'push') { expect(opts.repo?.token).toBeTruthy(); return { stdout: '', stderr: '' }; }
    return { stdout: '', stderr: '' };
  };
}

async function linkRepository(projectId: string): Promise<void> {
  const { db } = getDb();
  const { encrypt } = await import('../lib/crypto');
  const connId = '01JCONNTEST00000000000000A';
  await db.insert(schema.gitConnections).values({ id: connId, provider: 'github', credentials: encrypt(JSON.stringify({ token: 'ghp_repo_token_secret' })), webhookSecret: 'w', status: 'connected' }).onConflictDoNothing();
  const repoId = '01JREPOTEST00000000000000A';
  await db.insert(schema.gitRepositories).values({ id: repoId, connectionId: connId, externalId: '1', fullName: 'acme/app', defaultBranch: 'main' }).onConflictDoNothing();
  await db.insert(schema.projectRepositories).values({ projectId, repositoryId: repoId }).onConflictDoNothing();
}

/** Each scenario starts from an empty queue: leftovers of earlier tests are cancelled. */
async function newTask(title: string): Promise<{ id: string; version: number }> {
  const { db } = getDb();
  await drainOutbox();
  for (const status of ['queued', 'waiting_quota', 'claimed'] as const) {
    await db.update(schema.agentRuns).set({ status: 'cancelled' })
      .where(and(eq(schema.agentRuns.agentUserId, agentId), eq(schema.agentRuns.status, status)));
  }
  return json(reqAs(ws.users.owner!.cookie).post('/tasks', { projectId: ws.projectId, title, statusId: ws.todoStatusId }));
}

async function assign(taskId: string, ids: string[]): Promise<void> {
  const owner = reqAs(ws.users.owner!.cookie);
  const t = await json(owner.get(`/tasks/${taskId}`));
  const res = await owner.patch(`/tasks/${taskId}`, { version: t.version, assigneeIds: ids });
  if (res.status !== 200) throw new Error(`assign failed ${res.status} ${await res.text()}`);
  await drainOutbox();
}

async function runToEnd(taskId: string) {
  const [run] = await runsForTask(taskId);
  const [claimed] = await claimRuns('test-worker', 1);
  expect(claimed?.id).toBe(run!.id);
  await executeRun(localRunBackend, toClaimedRun(claimed!));
  const { db } = getDb();
  const [after] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run!.id));
  return after!;
}

beforeAll(async () => {
  await resetDb();
  env.agentWorkDir = `/tmp/claude-0/ordi-agent-tests-${process.pid}`;
  await mkdir(env.agentWorkDir, { recursive: true });
  const users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'DSP');
  primaryId = (await addCredential(users, { label: 'Primary', secret: 'sk-ant-primary-secret-value', slot: 'primary' })).id;
  const agent = await createAgent(users, { name: 'Claude', maxRunMinutes: 5, instructions: 'Prefer small diffs.' });
  agentId = agent.id;
  await addProjectMember(users, ws.projectId, agent.id);
  await linkRepository(ws.projectId);
  setGitRunner(fakeGit());
});

afterEach(() => { restoreAdapter?.(); restoreAdapter = null; setGitRunner(fakeGit()); });

describe('dispatch', () => {
  it('queues a run when a task is assigned to an agent, and only one active run per task', async () => {
    const task = await newTask('Queue me');
    await assign(task.id, [agentId]);
    const runs = await runsForTask(task.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'queued', trigger: 'assigned', agentUserId: agentId, requestedBy: ws.users.owner!.userId });
    // The acknowledgement comes with the ack event; a second assignment is coalesced.
    await assign(task.id, []);
    await assign(task.id, [agentId]);
    expect(await runsForTask(task.id)).toHaveLength(1);
    const events = await eventsForRun(runs[0]!.id);
    expect(events[0]!.type).toBe('status');
  });

  it('the events endpoint returns the tail of a long log, and reads forward from ?after=', async () => {
    const { db } = getDb();
    const task = await newTask('Long log');
    await assign(task.id, [agentId]);
    const [run] = await runsForTask(task.id);
    // The ack event is already there; top the run up well past one page.
    const existing = (await eventsForRun(run!.id)).length;
    const total = existing + 620;
    await db.insert(schema.agentRunEvents).values(
      Array.from({ length: total - existing }, (_, i) => ({
        id: ulid(), runId: run!.id, seq: existing + i + 1, type: 'log', payload: { message: `line ${existing + i + 1}` },
      })),
    );
    const owner = reqAs(ws.users.owner!.cookie);
    const tail = (await json(owner.get(`/agent-runs/${run!.id}/events`))).data as { seq: number }[];
    expect(tail).toHaveLength(500);
    expect(tail[0]!.seq).toBe(total - 499);
    expect(tail.at(-1)!.seq).toBe(total);
    const incremental = (await json(owner.get(`/agent-runs/${run!.id}/events?after=${total - 3}`))).data as { seq: number }[];
    expect(incremental.map((e) => e.seq)).toEqual([total - 2, total - 1, total]);
  });

  it('does not dispatch for humans or disabled agents', async () => {
    const task = await newTask('Humans only');
    await assign(task.id, [ws.users.member!.userId]);
    expect(await runsForTask(task.id)).toHaveLength(0);
    const owner = reqAs(ws.users.owner!.cookie);
    const sleepy = await createAgent(ws.users, { name: 'Sleepy' });
    await addProjectMember(ws.users, ws.projectId, sleepy.id);
    await owner.post(`/agents/${sleepy.id}/disable`);
    const other = await newTask('Disabled agent');
    const t = await json(owner.get(`/tasks/${other.id}`));
    // Inactive users are refused as assignees, by the picker and the API alike; no run appears.
    expect((await owner.patch(`/tasks/${other.id}`, { version: t.version, assigneeIds: [sleepy.id] })).status).toBe(400);
    await drainOutbox();
    expect(await runsForTask(other.id)).toHaveLength(0);
  });

  it('two agents on one task each get their own run', async () => {
    const task = await newTask('Pair');
    const second = await createAgent(ws.users, { name: 'Second' });
    await addProjectMember(ws.users, ws.projectId, second.id);
    await assign(task.id, [agentId, second.id]);
    const runs = await runsForTask(task.id);
    expect(runs.map((r) => r.agentUserId).sort()).toEqual([agentId, second.id].sort());
    const { db } = getDb();
    await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(eq(schema.agentRuns.taskId, task.id));
    await db.update(schema.agentProfiles).set({ enabled: false }).where(eq(schema.agentProfiles.userId, second.id));
  });

  it('a closed task gets no run, whether assigned or commented on', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Already done');
    const statuses = (await json(owner.get(`/projects/${ws.projectId}/task-statuses`))).data as { id: string; category: string }[];
    const doneStatus = statuses.find((s) => s.category === 'done')!;
    const t = await json(owner.get(`/tasks/${task.id}`));
    await owner.patch(`/tasks/${task.id}`, { version: t.version, statusId: doneStatus.id });
    await assign(task.id, [agentId]);
    expect(await runsForTask(task.id)).toHaveLength(0);
    await owner.post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Reopen?' }] }] } });
    await drainOutbox();
    expect(await runsForTask(task.id)).toHaveLength(0);
  });

  it('an agent cannot cancel or retry runs with its own token', async () => {
    const task = await newTask('Hands off');
    await assign(task.id, [agentId]);
    const [run] = await runsForTask(task.id);
    const runsSvc = await import('../domains/agents/runs');
    await expect(cancelRun(await agentActor(agentId), run!.id)).rejects.toMatchObject({ code: 'forbidden' });
    await cancelRun(await agentActor(ws.users.owner!.userId), run!.id);
    await expect(runsSvc.retryRun(await agentActor(agentId), run!.id)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('claim respects per-agent concurrency', async () => {
    const a = await newTask('Conc A');
    const b = await newTask('Conc B');
    await assign(a.id, [agentId]);
    await assign(b.id, [agentId]);
    const first = await claimRuns('w1', 5);
    expect(first).toHaveLength(1); // concurrency 1: the second stays queued
    const second = await claimRuns('w1', 5);
    expect(second).toHaveLength(0);
    const { db } = getDb();
    await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(eq(schema.agentRuns.id, first[0]!.id));
    expect(await claimRuns('w1', 5)).toHaveLength(1);
    await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(and(eq(schema.agentRuns.taskId, b.id)));
  });
});

describe('the worker end to end', () => {
  it('succeeds: token minted with the role scope, brief and rules built, gateway servers wired, branch published, comment posted, status moved, token revoked', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Fix the retry logic');
    await assign(task.id, [agentId]);
    let seen: RuntimeRunInput | null = null;
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      seen = input;
      await input.onEvent({ type: 'init', sessionId: 'sess-42', model: 'claude-test', mcpServers: [{ name: 'ordi', status: 'connected' }] });
      await input.onEvent({ type: 'assistant', text: `Using sk-ant-primary-secret-value now`, toolUses: [] });
      await writeFile(`${input.cwd}/fix.txt`, 'fixed');
      return done({ branch: null });
    }));
    const gitLog: string[][] = [];
    setGitRunner(fakeGit(gitLog));

    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    expect(run.branch).toMatch(/dsp-\d+-fix-the-retry-logic$/);
    // The commit it pushed, for the forge's delivery to be matched by.
    expect(run.headSha).toBe(HEAD_SHA);
    expect(run.usage).toMatchObject({ costUsd: 0.01, turns: 2, credentialId: primaryId });
    expect(run.sessionId).toBe('sess-42');

    // The runtime got the rebuilt input.
    const input = seen!;
    // A credential now also names its provider and any custom base URL; the
    // primary one here is a native Anthropic key, so the URL stays null.
    // It carries where a rotated one goes back to (ORD-70).
    expect(input.credential).toEqual({
      provider: 'anthropic', kind: 'api_key', secret: 'sk-ant-primary-secret-value', baseUrl: null, onRotated: expect.any(Function),
    });
    expect(input.prompt).toContain('DSP-');
    expect(input.prompt).toContain('Fix the retry logic');
    expect(input.systemAppend).toContain('Prefer small diffs.');
    expect(input.systemAppend).toMatch(/review/i);
    expect(Object.keys(input.mcpServers)).toEqual(['ordi']);
    expect(input.mcpServers.ordi!.url).toContain('/api/v1/mcp');
    expect(input.allowedTools).toContain('mcp__ordi');
    expect(input.maxTurns).toBe(200);
    expect(input.cwd).toContain(task.id);

    // Git: clone, branch, push with the repo token; the token never reaches the log.
    expect(gitLog.some((a) => a[0] === 'clone')).toBe(true);
    expect(gitLog.some((a) => a[0] === 'checkout' && a[1] === '-b')).toBe(true);
    expect(gitLog.some((a) => a[0] === 'push')).toBe(true);
    const events = await eventsForRun(run.id);
    const dump = JSON.stringify(events);
    expect(dump).not.toContain('sk-ant-primary-secret-value');
    expect(dump).not.toContain('ghp_repo_token_secret');
    expect(dump).toContain('[redacted]');
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['status', 'log', 'init', 'assistant', 'result']));

    // The task: comment from the agent, status moved to review.
    const detail = await json(owner.get(`/tasks/${task.id}?include=comments`));
    expect(detail.statusId).toBe(ws.reviewStatusId);
    const agentComments = (detail.comments as { authorId: string }[]).filter((c) => c.authorId === agentId);
    expect(agentComments.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(agentComments.at(-1))).toContain('Fixed the retry logic');
    // Addressed to the person who assigned the task: a real mention, not "@Name" as text.
    expect(JSON.stringify(agentComments.at(-1))).toContain(`"type":"mention","attrs":{"id":"${ws.users.owner!.userId}"`);

    // The per-run token is revoked and was scoped to the agent role.
    const { db } = getDb();
    const [tok] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, run.tokenId!));
    expect(tok!.revokedAt).not.toBeNull();
    expect(tok!.scopes).toEqual(expect.arrayContaining(['projects.read', 'projects.write', 'kb.read']));
    expect(tok!.scopes).not.toContain('finance.read');

    // The pull request is not copied into task links – git links, written by the forge's webhook, are where it shows.
    expect(await db.select().from(schema.taskLinks).where(eq(schema.taskLinks.taskId, task.id))).toHaveLength(0);

    // Activity names the agent as the actor.
    const acts = await db.select().from(schema.activityLog).where(and(eq(schema.activityLog.entityId, task.id), eq(schema.activityLog.action, 'agent_run_succeeded')));
    expect(acts[0]!.actorType).toBe('agent');

    // Runs are readable by task viewers with the agent's name.
    const list = await listRuns(await agentActor(ws.users.member!.userId), { taskId: task.id, limit: 10 });
    expect(list[0]!.agentName).toBe('Claude');
  });

  it('a needs_input report posts the question, ends the run as needs_input, and pushes the work so far without a pull request', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Ambiguous');
    await assign(task.id, [agentId]);
    const gitLog: string[][] = [];
    setGitRunner(fakeGit(gitLog));
    restoreAdapter = setRuntimeAdapter(adapter(async () => ({
      status: 'needs_input', sessionId: 's2', message: '', error: null, usage, retryAt: null,
      report: { status: 'needs_input', summary: 'Need the target API version', verification: null, risks: null, prUrl: null, branch: null, question: 'Should this target v1 or v2?' },
    })));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('needs_input');
    // The checkout is deleted when the run ends; the commits made before the
    // question have to be on origin for the follow-up to find them.
    expect(gitLog.some((a) => a[0] === 'push')).toBe(true);
    expect(run.headSha).toBe(HEAD_SHA);
    expect(run.branch).toBeTruthy();
    expect(run.prUrl).toBeNull();


    const detail = await json(owner.get(`/tasks/${task.id}?include=comments`));
    expect(JSON.stringify(detail.comments)).toContain('v1 or v2');
    expect(detail.statusId).toBe(ws.todoStatusId);
    const { db } = getDb();
    const notes = await db.select().from(schema.notifications).where(eq(schema.notifications.userId, ws.users.owner!.userId));
    await drainOutbox();
    const after = await db.select().from(schema.notifications).where(eq(schema.notifications.userId, ws.users.owner!.userId));
    expect(after.some((n) => n.type === 'agent.needs_input')).toBe(true);
    expect(after.length).toBeGreaterThanOrEqual(notes.length);
  });

  it('a rate-limited primary switches to the fallback credential; with none left the run waits for quota', async () => {
    const fallback = await addCredential(ws.users, { label: 'Fallback', secret: 'sk-ant-fallback-secret-value', slot: 'fallback' });
    const task = await newTask('Limited');
    await assign(task.id, [agentId]);
    const secrets: string[] = [];
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      secrets.push(input.credential.secret);
      if (input.credential.secret.includes('primary')) {
        return { status: 'rate_limited', sessionId: null, message: '', error: "You've hit your usage limit", usage, retryAt: Date.now() + 60_000, report: null };
      }
      return done();
    }));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    expect(secrets).toEqual(['sk-ant-primary-secret-value', 'sk-ant-fallback-secret-value']);
    expect((run.usage as { credentialId: string }).credentialId).toBe(fallback.id);

    // Both limited: park the run until the window resets, token revoked meanwhile.
    const owner = reqAs(ws.users.owner!.cookie);
    await owner.del(`/agent-credentials/${fallback.id}`);
    const parked = await newTask('Parked');
    await assign(parked.id, [agentId]);
    restoreAdapter();
    restoreAdapter = setRuntimeAdapter(adapter(async () => ({ status: 'rate_limited', sessionId: 's-rl', message: '', error: 'limit', usage, retryAt: Date.now() + 3600_000, report: null })));
    const parkedGit: string[][] = [];
    setGitRunner(fakeGit(parkedGit));
    const waiting = await runToEnd(parked.id);
    expect(waiting.status).toBe('waiting_quota');
    expect(waiting.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    // Parked, not abandoned: the work is pushed and the run resumes the same session on the same branch.
    expect(parkedGit.some((a) => a[0] === 'push')).toBe(true);
    expect(waiting.sessionId).toBe('s-rl');
    expect(waiting.branch).toMatch(/dsp-\d+-/);
    const { db } = getDb();
    const [tok] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.userId, agentId)).orderBy(desc(schema.apiTokens.createdAt)).limit(1);
    expect(tok!.revokedAt).not.toBeNull();
    // Not claimable until the retry time.
    expect((await claimRuns('w', 5)).length).toBe(0);
    await db.update(schema.agentRuns).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.agentRuns.id, waiting.id));
    const reclaimed = await claimRuns('w', 5);
    expect(reclaimed.map((r) => r.id)).toContain(waiting.id);
    await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(eq(schema.agentRuns.id, waiting.id));
  });

  it('a failed runtime posts the error and does not move the task', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Broken');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => ({ status: 'failed', sessionId: 's3', message: '', error: 'Reached maximum number of turns (60)', usage, retryAt: null, report: null })));
    const gitLog: string[][] = [];
    setGitRunner(fakeGit(gitLog));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('maximum number of turns');
    // Unfinished work is pushed to the branch, but no pull request is opened.
    expect(gitLog.some((a) => a[0] === 'push')).toBe(true);
    expect(run.branch).toMatch(/dsp-\d+-broken$/);
    expect(run.prUrl).toBeNull();
    const detail = await json(owner.get(`/tasks/${task.id}?include=comments`));
    expect(detail.statusId).toBe(ws.todoStatusId);
    const last = JSON.stringify((detail.comments as unknown[]).at(-1));
    expect(last).toContain('Max turns');
    expect(last).toContain(run.branch);
    // Retry queues a new run that resumes the session; cancel/retry need write on the project.
    const memberActor = await agentActor(ws.users.member!.userId);
    const retried = await (await import('../domains/agents/runs')).retryRun(memberActor, run.id);
    expect(retried.trigger).toBe('retry');
    expect(retried.sessionId).toBe('s3');
    expect(retried.parentRunId).toBe(run.id);
    // The retry resumes the session and tells the agent it is continuing.
    let resumed: RuntimeRunInput | null = null;
    restoreAdapter();
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => { resumed = input; return done(); }));
    const [claimed] = await claimRuns('w', 1);
    await executeRun(localRunBackend, toClaimedRun(claimed!));
    expect(resumed!.resume).toBe('s3');
    expect(resumed!.prompt).toContain('Continue');
    expect(resumed!.prompt).toContain('git status');
  });

  it('two agents running on one task at once each have their own checkout, harness home and branch, and neither waits on the other (ORD-75)', async () => {
    const task = await newTask('Side by side');
    const second = await createAgent(ws.users, { name: 'Second' });
    await addProjectMember(ws.users, ws.projectId, second.id);
    await assign(task.id, [agentId, second.id]);
    const seen = new Map<string, RuntimeRunInput>();
    const waited: string[] = [];
    setWorkerTestHooks({ waiting: (runId) => waited.push(runId) });
    let firstStarted!: () => void;
    const firstIsRunning = new Promise<void>((resolve) => { firstStarted = resolve; });
    let letFirstFinish!: () => void;
    const secondIsDone = new Promise<void>((resolve) => { letFirstFinish = resolve; });
    let firstFileAfter: string | null = null;
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      const who = input.configDir === harnessDir({ taskId: task.id, agentUserId: agentId }) ? agentId : second.id;
      seen.set(who, input);
      await writeFile(`${input.cwd}/work.txt`, who);
      if (who === agentId) {
        // The first agent is mid-run while the second prepares, runs and cleans up.
        firstStarted();
        await secondIsDone;
        firstFileAfter = await readFile(`${input.cwd}/work.txt`, 'utf8').catch(() => null);
      }
      return done();
    }));
    try {
      const claimed = await claimRuns('pair-worker', 2);
      expect(claimed.map((r) => r.agentUserId).sort()).toEqual([agentId, second.id].sort());
      const firstRun = claimed.find((r) => r.agentUserId === agentId)!;
      const secondRun = claimed.find((r) => r.agentUserId === second.id)!;
      const first = executeRun(localRunBackend, toClaimedRun(firstRun));
      await firstIsRunning;
      await executeRun(localRunBackend, toClaimedRun(secondRun));
      // The second run's prepare (clean, clone) and cleanup left the first one's checkout alone.
      await expect(stat(checkoutDir({ taskId: task.id, agentUserId: agentId }))).resolves.toBeTruthy();
      await expect(stat(checkoutDir({ taskId: task.id, agentUserId: second.id }))).rejects.toBeTruthy();
      letFirstFinish();
      await first;
      expect(firstFileAfter).toBe(agentId);
      expect(waited).toEqual([]);

      const a = seen.get(agentId)!;
      const b = seen.get(second.id)!;
      expect(a.cwd).toBe(checkoutDir({ taskId: task.id, agentUserId: agentId }));
      expect(b.cwd).toBe(checkoutDir({ taskId: task.id, agentUserId: second.id }));
      expect(b.configDir).toBe(harnessDir({ taskId: task.id, agentUserId: second.id }));
      expect(a.configDir).not.toBe(b.configDir);

      // Both were queued before either was prepared: each names its branch with its own handle.
      const { db } = getDb();
      const rows = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.taskId, task.id));
      const branchOf = (id: string) => rows.find((r) => r.agentUserId === id)!.branch!;
      expect(rows.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
      expect(branchOf(agentId)).toMatch(new RegExp(`dsp-\\d+-side-by-side-${agentBranchHandle({ id: agentId, name: 'Claude' })}$`));
      expect(branchOf(second.id)).toMatch(new RegExp(`dsp-\\d+-side-by-side-${agentBranchHandle({ id: second.id, name: 'Second' })}$`));
      expect(branchOf(agentId)).not.toBe(branchOf(second.id));
    } finally {
      setWorkerTestHooks(null);
      const { db } = getDb();
      await db.update(schema.agentProfiles).set({ enabled: false }).where(eq(schema.agentProfiles.userId, second.id));
    }
  });

  it('an agent alone on a task names its branch as before, without a handle', async () => {
    const task = await newTask('On my own');
    await assign(task.id, [agentId]);
    const run = await runToEnd(task.id);
    expect(run.branch).toMatch(/dsp-\d+-on-my-own$/);
  });

  it('the harness home survives between runs of a task, so a follow-up can resume the session', async () => {
    const task = await newTask('Remember me');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      expect(input.configDir).toBe(harnessDir({ taskId: task.id, agentUserId: agentId }));
      await writeFile(`${input.configDir}/transcript.jsonl`, 'hello');
      return done();
    }));
    const first = await runToEnd(task.id);
    expect(first.status).toBe('succeeded');
    // The checkout is gone, the harness home is not.
    await expect(stat(checkoutDir({ taskId: task.id, agentUserId: agentId }))).rejects.toBeTruthy();
    expect(await readFile(`${harnessDir({ taskId: task.id, agentUserId: agentId })}/transcript.jsonl`, 'utf8')).toBe('hello');

    // Retention: an old task directory is not enough; the agent's last run
    // on the task, in the database, is what makes its directory go.
    const old = new Date(Date.now() - 40 * 86_400_000);
    await utimes(taskDir(task.id), old, old);
    await pruneSessions(localRunBackend);
    await expect(stat(harnessDir({ taskId: task.id, agentUserId: agentId }))).resolves.toBeTruthy();
    const { db } = getDb();
    await db.update(schema.agentRuns).set({ createdAt: old, claimedAt: old, finishedAt: old }).where(eq(schema.agentRuns.taskId, task.id));
    expect(await pruneSessions(localRunBackend)).toBeGreaterThanOrEqual(1);
    // The agent's directory went, and the task's with it once it was empty.
    await expect(stat(taskDir(task.id))).rejects.toBeTruthy();
  });

  it('a prune while a second agent starts on a task whose directory is old keeps that agent\'s checkout (ORD-75)', async () => {
    const task = await newTask('Old task, new agent');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => done()));
    expect((await runToEnd(task.id)).status).toBe('succeeded');
    // The first agent's last run was 31 days ago, and so was the task directory's last change.
    const old = new Date(Date.now() - 31 * 86_400_000);
    const { db } = getDb();
    await db.update(schema.agentRuns).set({ createdAt: old, claimedAt: old, finishedAt: old }).where(eq(schema.agentRuns.taskId, task.id));
    await utimes(taskDir(task.id), old, old);
    const second = await createAgent(ws.users, { name: 'Latecomer' });
    await addProjectMember(ws.users, ws.projectId, second.id);
    const theirs = { taskId: task.id, agentUserId: second.id };
    let pruned = -1;
    let checkoutDuringRun = false;
    restoreAdapter();
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      await writeFile(`${input.cwd}/work.txt`, 'mine');
      pruned = await pruneSessions(localRunBackend);
      checkoutDuringRun = (await readFile(`${input.cwd}/work.txt`, 'utf8').catch(() => null)) === 'mine';
      return done();
    }));
    try {
      const runId = await queueRun({ agentUserId: second.id, taskId: task.id, projectId: ws.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
      const [claimed] = await claimRuns('late-worker', 1);
      expect(claimed?.id).toBe(runId);
      await executeRun(localRunBackend, toClaimedRun(claimed!));
      expect(pruned).toBeGreaterThanOrEqual(1);
      expect(checkoutDuringRun).toBe(true);
      // The first agent's old directory went; the second's harness home is still there after its run.
      await expect(stat(taskAgentDir({ taskId: task.id, agentUserId: agentId }))).rejects.toBeTruthy();
      await expect(stat(harnessDir(theirs))).resolves.toBeTruthy();
      expect((await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId!)))[0]!.status).toBe('succeeded');
    } finally {
      await db.update(schema.agentProfiles).set({ enabled: false }).where(eq(schema.agentProfiles.userId, second.id));
    }
  });

  it('a run leaves the task\'s old shared checkout alone and warns in its log when it holds unpushed commits (ORD-75)', async () => {
    const task = await newTask('Old checkout');
    await assign(task.id, [agentId]);
    // The fake git counts one commit on no remote in any checkout with a .git.
    await mkdir(`${legacyCheckoutDir(task.id)}/.git`, { recursive: true });
    await writeFile(`${legacyCheckoutDir(task.id)}/kept.txt`, 'kept');
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      expect(input.cwd).toBe(checkoutDir({ taskId: task.id, agentUserId: agentId }));
      return done();
    }));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    expect(await readFile(`${legacyCheckoutDir(task.id)}/kept.txt`, 'utf8')).toBe('kept');
    const warnings = (await eventsForRun(run.id)).filter((e) => e.type === 'error').map((e) => (e.payload as { message: string }).message);
    expect(warnings).toEqual([`The old shared checkout at ${legacyCheckoutDir(task.id)} has commits not on origin; recover them by hand, see docs/operations.md`]);
  });

  it('a retry whose session is gone starts a fresh one on the same branch instead of failing', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Lost session');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => ({ status: 'failed', sessionId: 'gone-1', message: '', error: 'Reached maximum number of turns (200)', usage, retryAt: null, report: null })));
    const first = await runToEnd(task.id);
    expect(first.status).toBe('failed');
    expect(first.branch).toMatch(/dsp-\d+-lost-session$/);

    await (await import('../domains/agents/runs')).retryRun(await agentActor(ws.users.owner!.userId), first.id);
    const inputs: RuntimeRunInput[] = [];
    restoreAdapter();
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      inputs.push(input);
      if (input.resume) return { status: 'failed', failure: 'session_lost', sessionId: input.resume, message: '', error: `No conversation found with session ID: ${input.resume}`, usage: { ...usage, turns: 0 }, retryAt: null, report: null };
      return { ...done(), sessionId: 'fresh-2' };
    }));
    const [claimed] = await claimRuns('w', 1);
    await executeRun(localRunBackend, toClaimedRun(claimed!));
    const { db } = getDb();
    const [after] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, claimed!.id));
    expect(after!.status).toBe('succeeded');
    expect(after!.sessionId).toBe('fresh-2');
    expect(inputs).toHaveLength(2);
    expect(inputs[0]!.resume).toBe('gone-1');
    expect(inputs[1]!.resume).toBeNull();
    // The second attempt gets the full brief plus a pointer at the branch, not the "Continue" brief.
    expect(inputs[1]!.prompt).toContain('# DSP-');
    expect(inputs[1]!.prompt).toContain('Earlier work');
    expect(inputs[1]!.prompt).toContain(first.branch);
    expect(inputs[1]!.prompt).not.toContain('# Continue');
    const events = await eventsForRun(claimed!.id);
    expect(JSON.stringify(events)).toContain('not on this worker');
    const detail = await json(owner.get(`/tasks/${task.id}?include=comments`));
    expect(JSON.stringify((detail.comments as unknown[]).at(-1))).not.toContain('No conversation found');
  });

  it('a tool result with NUL bytes is logged without them and does not end the run', async () => {
    const task = await newTask('Binary output');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      // Postgres rejects \u0000 in jsonb; a build log or a binary read can carry it.
      await input.onEvent({ type: 'tool_result', toolUseId: 'tu-1', text: 'ELF\u0000\u0000\u0001 header\u0000', isError: false });
      await input.onEvent({ type: 'assistant', text: 'still going', toolUses: [] });
      return done();
    }));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    const events = await eventsForRun(run.id);
    const result = events.find((e) => e.type === 'tool_result');
    expect((result!.payload as { text: string }).text).toBe('ELF\u0001 header');
    expect(events.some((e) => e.type === 'assistant')).toBe(true);
  });

  it('a new branch takes the English slug the runtime suggests, in any task language', async () => {
    const task = await newTask('Додати доступну кількість днів відпустки');
    await assign(task.id, [agentId]);
    let seen: RuntimeRunInput | null = null;
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => { seen = input; return done(); }, 'Show Remaining Leave Days'));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    expect(run.branch).toMatch(/^feature\/dsp-\d+-show-remaining-leave-days$/);
    expect(seen!.prompt).toContain('show-remaining-leave-days');
  });

  it('without a suggestion the branch falls back to the transliterated title', async () => {
    const task = await newTask('Звіт по відпустках');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => done()));
    const run = await runToEnd(task.id);
    expect(run.branch).toMatch(/^feature\/dsp-\d+-zvit-po-vidpustkakh$/);
  });

  it('a secret pasted into the title stays out of the fallback branch, the commit subject and the pull request title', async () => {
    const task = await newTask('Login fails, password: FakePass42');
    await assign(task.id, [agentId]);
    let seen: RuntimeRunInput | null = null;
    // No suggestion: the branch falls back to the title.
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => { seen = input; return done(); }));
    const gitLog: string[][] = [];
    const base = fakeGit(gitLog);
    // Something is staged, so the leftovers get a commit of their own.
    setGitRunner(async (args, opts) => (args[0] === 'diff' && args[1] === '--cached' ? { stdout: 'fix.txt\n', stderr: '' } : base(args, opts)));
    const opened: { title: string }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).includes('/pulls')) return realFetch(url, init);
      if (init?.method !== 'POST') return new Response('[]', { status: 200 });
      opened.push(JSON.parse(String(init.body)) as { title: string });
      return new Response(JSON.stringify({ html_url: 'https://github.com/acme/app/pull/1' }), { status: 201 });
    }) as typeof fetch;
    let run;
    try {
      run = await runToEnd(task.id);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(run.status).toBe('succeeded');
    expect(run.branch).toMatch(/^feature\/dsp-\d+-login-fails-password$/);
    const [, number] = /dsp-(\d+)-/.exec(run.branch!)!;
    const subject = `DSP-${number}: Login fails, password: ${PASTED_SECRET_MARKER}`;
    expect(gitLog.find((a) => a[0] === 'commit')).toEqual(['commit', '-m', subject]);
    expect(opened.map((p) => p.title)).toEqual([subject]);
    expect(run.prUrl).toBe('https://github.com/acme/app/pull/1');
    expect(seen!.prompt).toContain(run.branch!);
    for (const out of [run.branch!, seen!.prompt, ...gitLog.flat(), ...opened.map((p) => p.title)]) {
      expect(out.toLowerCase()).not.toContain('fakepass42');
    }
    expect(run.branch).not.toContain('secret-removed');
  });

  it('a push refused with 403 keeps the checkout and tells the user what to fix', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Denied');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => done()));
    setGitRunner(async (args, opts) => {
      if (args[0] === 'clone') { await mkdir(args[args.length - 1]!, { recursive: true }); return { stdout: '', stderr: '' }; }
      if (args[0] === 'rev-list') return { stdout: '1\n', stderr: '' };
      if (args[0] === 'push') throw new Error(`Command failed: git push -u origin ${opts.cwd}\nremote: Permission to acme/app.git denied to ordi[bot].\nfatal: unable to access: The requested URL returned error: 403`);
      return { stdout: '', stderr: '' };
    });
    const run = await runToEnd(task.id);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('write access');
    await expect(stat(checkoutDir({ taskId: task.id, agentUserId: agentId }))).resolves.toBeTruthy();
    const detail = await json(owner.get(`/tasks/${task.id}?include=comments`));
    const last = JSON.stringify((detail.comments as unknown[]).at(-1));
    expect(last).toContain('Installed GitHub Apps');
    expect(last).toContain('Retry');
  });

  it('a cancel request aborts a running run', async () => {
    const task = await newTask('Cancel me');
    await assign(task.id, [agentId]);
    const [queued] = await runsForTask(task.id);
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      await cancelRun(await agentActor(ws.users.owner!.userId), queued!.id);
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 'failed', sessionId: null, message: '', error: 'aborted', usage, retryAt: null, report: null };
    }));
    const [claimed] = await claimRuns('w', 1);
    // The worker polls for cancellation every 5s; shorten the wait by racing the poll.
    const started = Date.now();
    await executeRun(localRunBackend, toClaimedRun(claimed!));
    const { db } = getDb();
    const [after] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, queued!.id));
    expect(after!.status).toBe('cancelled');
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);

  it('a human comment while the run is in flight becomes a follow-up that resumes the session', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Talk to me');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => {
      await owner.post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Also update the docs' }] }] } });
      return done();
    }));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    const runs = (await runsForTask(task.id)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ trigger: 'comment', status: 'queued', sessionId: 'sess-42', parentRunId: run.id });

    // The follow-up prompt carries the new comment, not the whole brief, and resumes.
    let followUp: RuntimeRunInput | null = null;
    restoreAdapter();
    const tasksSvc = await import('../domains/projects/service');
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      followUp = input;
      // The agent answers the teammate itself, the way the brief asks.
      await tasksSvc.addComment(await agentActor(agentId), task.id, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Docs updated, see the branch.' }] }] }, mentions: [] });
      return done({ summary: 'Docs updated too.' });
    }));
    const [claimed] = await claimRuns('w', 1);
    await executeRun(localRunBackend, toClaimedRun(claimed!));
    expect(followUp!.resume).toBe('sess-42');
    expect(followUp!.prompt).toContain('Also update the docs');
    expect(followUp!.prompt).toContain('Follow-up');
    // The brief names the person to answer, with the id to mention.
    expect(followUp!.prompt).toContain(ws.users.owner!.userId);
    // No second, English copy of the report on top of the agent's own comment.
    const detail = await json(reqAs(ws.users.owner!.cookie).get(`/tasks/${task.id}?include=comments`));
    const texts = (detail.comments as { authorId: string; body: unknown }[]).filter((c) => c.authorId === agentId).map((c) => JSON.stringify(c.body));
    expect(texts.some((t) => t.includes('Docs updated, see the branch.'))).toBe(true);
    expect(texts.some((t) => t.includes('Docs updated too.'))).toBe(false);
  });

  it('an agent a mention started follows up only on a mention whose author may start it (R49)', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const member = reqAs(ws.users.member!.cookie);
    const guarded = await createAgent(ws.users, { name: 'Guarded follow-up', assignPolicy: 'project_admins' });
    await addProjectMember(ws.users, ws.projectId, guarded.id);
    const doc = (text: string, mention?: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [
      ...(mention ? [{ type: 'mention', attrs: { id: mention, label: 'Guarded' } }] : []), { type: 'text', text },
    ] }] });

    // Started by an admin's mention, not assigned. A member's mention and a
    // plain comment written while it runs start nothing afterwards.
    const task = await newTask('Mentioned, not assigned');
    await owner.post(`/tasks/${task.id}/comments`, { body: doc(' please look', guarded.id) });
    await drainOutbox();
    expect((await runsForTask(task.id)).map((r) => r.agentUserId)).toEqual([guarded.id]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => {
      const refused = await json(member.post(`/tasks/${task.id}/comments`, { body: doc(' and this too', guarded.id) }));
      expect(refused.agentsNotStarted.map((a: { userId: string }) => a.userId)).toEqual([guarded.id]);
      await member.post(`/tasks/${task.id}/comments`, { body: doc('Thanks!') });
      return done();
    }));
    expect((await runToEnd(task.id)).status).toBe('succeeded');
    await drainOutbox();
    expect(await runsForTask(task.id)).toHaveLength(1);

    // An admin's mention during the run does become the follow-up.
    restoreAdapter();
    const other = await newTask('Mentioned again by an admin');
    await owner.post(`/tasks/${other.id}/comments`, { body: doc(' please look', guarded.id) });
    await drainOutbox();
    restoreAdapter = setRuntimeAdapter(adapter(async () => {
      await owner.post(`/tasks/${other.id}/comments`, { body: doc(' one more thing', guarded.id) });
      return done();
    }));
    const first = await runToEnd(other.id);
    expect(first.status).toBe('succeeded');
    const runs = (await runsForTask(other.id)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ agentUserId: guarded.id, trigger: 'comment', status: 'queued', parentRunId: first.id });
    // Later scenarios claim from the same queue.
    await drainOutbox();
    await getDb().db.update(schema.agentRuns).set({ status: 'cancelled' }).where(eq(schema.agentRuns.agentUserId, guarded.id));
  });

  it('a comment written while the run was still queued is not lost', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Early bird');
    await assign(task.id, [agentId]);
    await owner.post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Before you start: use v2' }] }] } });
    await drainOutbox();
    expect(await runsForTask(task.id)).toHaveLength(1); // coalesced into the queued run
    restoreAdapter = setRuntimeAdapter(adapter(async () => done()));
    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    const runs = (await runsForTask(task.id)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ trigger: 'comment', status: 'queued', sessionId: 'sess-42', branch: run.branch, parentRunId: run.id });
  });

  it('a comment on an idle task with an agent assignee queues a follow-up run', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await newTask('Idle');
    await assign(task.id, [agentId]);
    restoreAdapter = setRuntimeAdapter(adapter(async () => done()));
    await runToEnd(task.id);
    await owner.post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One more thing' }] }] } });
    await drainOutbox();
    const runs = await runsForTask(task.id);
    expect(runs.filter((r) => r.trigger === 'comment' && r.status === 'queued')).toHaveLength(1);
    // The agent's own comments never trigger it.
    const svc = await import('../domains/projects/service');
    await svc.addComment(await agentActor(agentId), task.id, { body: { type: 'doc', content: [] } });
    await drainOutbox();
    expect((await runsForTask(task.id)).filter((r) => r.trigger === 'comment')).toHaveLength(1);
  });

  it('stale running rows are re-queued, and failed after three attempts', async () => {
    const { db } = getDb();
    const task = await newTask('Stale');
    await assign(task.id, [agentId]);
    const [run] = await runsForTask(task.id);
    // updated_at is trigger-maintained, so "stale" is expressed through the cutoff instead.
    await db.update(schema.agentRuns).set({ status: 'running', attempts: 1 }).where(eq(schema.agentRuns.id, run!.id));
    expect(await requeueStaleRuns(new Date(Date.now() + 1000))).toBeGreaterThanOrEqual(1);
    let [after] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run!.id));
    expect(after!.status).toBe('queued');
    await db.update(schema.agentRuns).set({ status: 'running', attempts: 3 }).where(eq(schema.agentRuns.id, run!.id));
    await requeueStaleRuns(new Date(Date.now() + 1000));
    [after] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run!.id));
    expect(after!.status).toBe('failed');
  });

  it('resolves the review status by name, else the last in-progress status', async () => {
    const status = await completionStatus(ws.projectId, 'in_review');
    expect(status?.id).toBe(ws.reviewStatusId);
  });

  it('secrets pasted into the task stay out of what the branch-name model reads: the title and the description are redacted before the cut', async () => {
    // Fake values, joined so secret scanners do not take the source for a leak.
    const key = ['gh', 'p_', 'FAKEfake0000000000000000000000000000'].join('');
    const task = await newTask(`Rotate the deploy key ${key}`);
    // The password starts 5 characters before the 1500-character cut of the description.
    const filler = 'word '.repeat(297);
    const { db } = getDb();
    await db.update(schema.tasks).set({
      description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `${filler}password: FakePass42` }] }] },
    }).where(eq(schema.tasks.id, task.id));
    await assign(task.id, [agentId]);
    let slugInput: { title: string; description: string } | null = null;
    restoreAdapter = setRuntimeAdapter({
      ...adapter(async () => done()),
      suggestBranchSlug: async (input) => { slugInput = { title: input.title, description: input.description }; return 'rotate-deploy-key'; },
    });
    const run = await runToEnd(task.id);
    expect(run.status).toBe('succeeded');
    const seen = slugInput!;
    expect(seen.title).toBe(`Rotate the deploy key ${PASTED_SECRET_MARKER}`);
    expect(seen.description).toBe(`${filler}password: ${PASTED_SECRET_MARKER}`.slice(0, 1500));
    for (const leak of [key, 'FAKEfake', 'FakeP']) {
      expect(seen.title).not.toContain(leak);
      expect(seen.description).not.toContain(leak);
    }
    expect(run.branch).toMatch(/rotate-deploy-key$/);
  });

  it('a run without any credential fails with a clear reason', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const { db } = getDb();
    await db.update(schema.agentCredentials).set({ status: 'revoked', slot: null });
    const task = await newTask('No key');
    await assign(task.id, [agentId]);
    const run = await runToEnd(task.id);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/credential/i);
    expect((await json(owner.get(`/agents/${agentId}`))).dispatchable).toBe(false);
  });
});

describe('a worker process without the database', () => {
  it('stays online: the second heartbeat updates the row the first one inserted', async () => {
    env.agentWorkerSecret = 'test-worker-secret';
    const viaApp = async (url: string, init?: RequestInit) => app.request(url, init);
    const backend = createHttpRunBackend({ apiUrl: 'http://ordi.internal:3000', secret: 'test-worker-secret', fetch: viaApp });
    const info = { workerId: 'beating-worker', concurrency: 2, running: 0, runtimeAvailable: true, version: '1.33.0' };
    await backend.heartbeat(info);
    // The first heartbeat inserts; every one after it is an UPDATE, which the
    // optimistic-locking trigger broke while the version string lived in a
    // column named `version` (`'1.33.0' + 1`), so the worker went offline 35s in.
    await backend.heartbeat({ ...info, running: 1, version: '1.33.1' });
    const mine = (await listWorkers()).find((w) => w.id === 'beating-worker');
    expect(mine).toMatchObject({ running: 1, concurrency: 2, version: '1.33.1', online: true });
  });

  it('runs a task end to end through /api/v1/agent-worker, holding nothing but the shared secret', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    // The scenario before this one revoked every credential: connect one again.
    await addCredential(ws.users, { label: 'Primary again', secret: 'sk-ant-primary-secret-value', slot: 'primary' });
    const task = await newTask('Over HTTP');
    await assign(task.id, [agentId]);
    env.agentWorkerSecret = 'test-worker-secret';
    // The app's own handler stands in for the socket; the backend cannot tell the difference.
    const viaApp = async (url: string, init?: RequestInit) => app.request(url, init);
    const backend = createHttpRunBackend({ apiUrl: 'http://ordi.internal:3000', secret: 'test-worker-secret', fetch: viaApp });
    let seen: RuntimeRunInput | null = null;
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      seen = input;
      await input.onEvent({ type: 'assistant', text: 'Using sk-ant-primary-secret-value now', toolUses: [] });
      await writeFile(`${input.cwd}/fix.txt`, 'fixed');
      return done();
    }));
    const gitLog: string[][] = [];
    setGitRunner(fakeGit(gitLog));

    await backend.heartbeat({ workerId: 'http-worker', concurrency: 1, running: 0, runtimeAvailable: true, version: 'test' });
    const [claimed] = await backend.claim('http-worker', 1);
    expect(claimed?.taskId).toBe(task.id);
    await executeRun(backend, claimed!);

    const [run] = await runsForTask(task.id);
    expect(run!.status).toBe('succeeded');
    expect(run!.workerId).toBe('http-worker');
    // The runtime was pointed at the API the worker was given, not at localhost.
    // With the option that lists the run's core tools as always loaded (ORD-65).
    expect(seen!.mcpServers.ordi!.url).toBe('http://ordi.internal:3000/api/v1/mcp?preload=run');
    expect(seen!.mcpServers.ordi).not.toHaveProperty('alwaysLoad');
    expect(seen!.credential.secret).toBe('sk-ant-primary-secret-value');
    expect(gitLog.some((a) => a[0] === 'push')).toBe(true);
    // Scrubbing happens where the log is written, so a remote worker's events are as clean as a local one's.
    const dump = JSON.stringify(await eventsForRun(run!.id));
    expect(dump).not.toContain('sk-ant-primary-secret-value');
    expect(dump).not.toContain('ghp_repo_token_secret');
    expect(dump).toContain('[redacted]');
    const detail = await json(owner.get(`/tasks/${task.id}?include=comments`));
    expect(detail.statusId).toBe(ws.reviewStatusId);
    const { db } = getDb();
    const [tok] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, run!.tokenId!));
    expect(tok!.revokedAt).not.toBeNull();
    const [worker] = await db.select().from(schema.agentWorkers).where(eq(schema.agentWorkers.id, 'http-worker'));
    expect(worker?.appVersion).toBe('test');

    // The wrong secret is refused, and without one configured the router is closed.
    const wrong = createHttpRunBackend({ apiUrl: 'http://ordi.internal:3000', secret: 'not-it', fetch: viaApp });
    await expect(wrong.claim('x', 1)).rejects.toThrow(/401/);
    env.agentWorkerSecret = '';
    await expect(backend.claim('x', 1)).rejects.toThrow(/503/);
  });

  it('stores the tokens a run\'s Codex refreshed, encrypted, and the next run is given them (ORD-70)', async () => {
    const spent = JSON.stringify({ tokens: { refresh_token: 'rt-spent-ord70-value' } });
    const rotated = JSON.stringify({ tokens: { refresh_token: 'rt-rotated-ord70-value' }, last_refresh: '2026-11-29T00:00:00Z' });
    const codex = await addCredential(ws.users, { provider: 'openai', kind: 'subscription', label: 'ChatGPT plan', secret: spent, slot: 'primary' });
    env.agentWorkerSecret = 'test-worker-secret';
    const viaApp = async (url: string, init?: RequestInit) => app.request(url, init);
    const backend = createHttpRunBackend({ apiUrl: 'http://ordi.internal:3000', secret: 'test-worker-secret', fetch: viaApp });
    setGitRunner(fakeGit([]));
    const given: string[] = [];
    // A stand-in for the Codex adapter: it reports the refreshed tokens as removeCodexCredential does, and says them in the log.
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      given.push(input.credential.secret);
      if (input.credential.secret === spent) {
        await input.credential.onRotated!(rotated);
        await input.onEvent({ type: 'assistant', text: `auth.json now holds ${rotated}`, toolUses: [] });
      }
      return done();
    }));
    let finishedRunId = '';
    try {
      for (const title of ['Refreshes the tokens', 'Runs on the refreshed tokens']) {
        const task = await newTask(title);
        await assign(task.id, [agentId]);
        const [claimed] = await backend.claim('rotating-worker', 1);
        expect(claimed?.taskId).toBe(task.id);
        await executeRun(backend, claimed!);
        const [run] = await runsForTask(task.id);
        expect(run!.status).toBe('succeeded');
        finishedRunId = run!.id;
        // The log is scrubbed of the new tokens as of the old ones.
        expect(JSON.stringify(await eventsForRun(run!.id))).not.toContain('rt-rotated-ord70-value');
      }
      expect(given).toEqual([spent, rotated]);
      const { db } = getDb();
      const [row] = await db.select().from(schema.agentCredentials).where(eq(schema.agentCredentials.id, codex.id));
      expect(row!.secret).not.toContain('rt-rotated');
      expect(decrypt(row!.secret)).toBe(rotated);

      // Only an active Codex subscription, only with JSON, and only for a run a worker holds.
      await expect(backend.saveCredential(finishedRunId, codex.id, rotated)).rejects.toThrow(/4\d\d/);
      const key = await addCredential(ws.users, { label: 'A key', secret: 'sk-ant-not-rotated-value' });
      await expect(saveRotatedCredential(key.id, rotated)).rejects.toThrow(/Codex subscription/);
      await expect(saveRotatedCredential(codex.id, 'not json')).rejects.toThrow(/JSON/);
      expect(decrypt((await db.select().from(schema.agentCredentials).where(eq(schema.agentCredentials.id, codex.id)))[0]!.secret)).toBe(rotated);
    } finally {
      env.agentWorkerSecret = '';
    }
  });
});
