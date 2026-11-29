/**
 * Runs that belong to a conversation or an automation (plan 2026-11-28-001,
 * U3, R10-R16): such a run has no task, no repository and no built-in
 * tools, keeps its session per subject, goes before task runs in the claim,
 * and a claim that waits returns as soon as a run is queued.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdir } from 'node:fs/promises';
import { getDb, schema, eq, and, inArray } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, app } from './helpers';
import { setupWorkspace, createAgent, addProjectMember, addCredential, drainOutbox, eventsForRun, type Workspace } from './agents-helpers';
import { setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { setGitRunner, scratchDir, subjectHarnessDir, type GitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { createHttpRunBackend } from '../domains/agents/run-backend-http';
import { claimRuns, loadRun, queueRun, queueSubjectRun } from '../domains/agents/runs';
import { env } from '../env';

let ws: Workspace;
let agentId: string;
let restoreAdapter: (() => void) | null = null;
const gitCalls: string[][] = [];

const usage: RuntimeUsage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.01, turns: 1, durationMs: 50 };

function adapter(run: (input: RuntimeRunInput) => Promise<RuntimeOutcome>, runtime: 'claude_code' | 'codex' = 'claude_code'): RuntimeAdapter {
  return {
    runtime,
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    run,
  };
}

const answered = (sessionId: string, message: string): RuntimeOutcome => ({
  status: 'succeeded', sessionId, message, error: null, usage, retryAt: null, report: null,
});

const recordingGit: GitRunner = async (args) => {
  gitCalls.push(args);
  return { stdout: '', stderr: '' };
};

/** Every scenario starts from an empty queue. */
async function clearQueue(): Promise<void> {
  const { db } = getDb();
  await drainOutbox();
  await db.update(schema.agentRuns).set({ status: 'cancelled' })
    .where(inArray(schema.agentRuns.status, ['queued', 'waiting_quota', 'claimed', 'running']));
}

async function runToEnd(runId: string) {
  const [claimed] = await claimRuns('subject-worker', 1);
  expect(claimed?.id).toBe(runId);
  await executeRun(localRunBackend, toClaimedRun(claimed!));
  return loadRun(runId);
}

beforeAll(async () => {
  await resetDb();
  env.agentWorkDir = `/tmp/claude-0/ordi-agent-subject-tests-${process.pid}`;
  await mkdir(env.agentWorkDir, { recursive: true });
  const users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'SUB');
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-primary-secret-value', slot: 'primary' });
  const agent = await createAgent(users, { name: 'Assistant', maxRunMinutes: 5, concurrency: 3 });
  agentId = agent.id;
  await addProjectMember(users, ws.projectId, agent.id);
  setGitRunner(recordingGit);
});

afterEach(() => { restoreAdapter?.(); restoreAdapter = null; gitCalls.length = 0; });

describe('runs that belong to a conversation', () => {
  it('get no repository and no built-in tools, publish nothing, and the next turn resumes the session', async () => {
    await clearQueue();
    const conversationId = ulid();
    const subject = { kind: 'conversation' as const, id: conversationId };
    const seen: RuntimeRunInput[] = [];
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      seen.push(input);
      return answered('conv-session-1', 'Logged 2h on SUB-1.');
    }));

    const first = await queueSubjectRun({
      subject: 'conversation', subjectId: conversationId, agentUserId: agentId, prompt: 'Log 2h on SUB-1 for yesterday',
      trigger: 'message', requestedBy: ws.users.owner!.userId,
    });
    expect(first).toBeTruthy();
    // One active turn per conversation (R11): the next message waits for it.
    expect(await queueSubjectRun({
      subject: 'conversation', subjectId: conversationId, agentUserId: agentId, prompt: 'And 1h today', trigger: 'message', requestedBy: ws.users.owner!.userId,
    })).toBeNull();

    const done = await runToEnd(first!);
    expect(done).toMatchObject({ subject: 'conversation', conversationId, taskId: null, projectId: null, status: 'succeeded', sessionId: 'conv-session-1', summary: 'Logged 2h on SUB-1.' });

    const input = seen[0]!;
    expect(input.prompt).toBe('Log 2h on SUB-1 for yesterday');
    expect(input.resume).toBeNull();
    expect(input.cwd).toBe(scratchDir(subject));
    expect(input.configDir).toBe(subjectHarnessDir(subject));
    // MCP only (R13): the ordi server, and none of the harness's own tools.
    expect(input.builtInTools).toBe(false);
    expect(Object.keys(input.mcpServers)).toEqual(['ordi']);
    expect(input.allowedTools.length).toBeGreaterThan(0);
    expect(input.allowedTools.every((t) => t.startsWith('mcp__'))).toBe(true);
    for (const tool of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'WebSearch']) expect(input.disallowedTools).toContain(tool);
    expect(input.extraEnv ?? {}).toEqual({});
    // No repository: nothing cloned, nothing pushed.
    expect(gitCalls).toEqual([]);

    // Nothing of a task's run: no notifications to fan out, no task activity.
    const { db } = getDb();
    const announced = await db.select().from(schema.events)
      .where(and(eq(schema.events.aggregateType, 'agent_run'), eq(schema.events.aggregateId, first!)));
    expect(announced).toEqual([]);
    expect((await eventsForRun(first!)).map((e) => e.type)).toContain('result');
    // The run token is revoked with the run's end, as a task run's is.
    const [token] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, done.tokenId!));
    expect(token?.revokedAt).toBeTruthy();

    // The next turn resumes the same session from the same harness home.
    const second = await queueSubjectRun({
      subject: 'conversation', subjectId: conversationId, agentUserId: agentId, prompt: 'And 1h today',
      trigger: 'message', requestedBy: ws.users.owner!.userId, parentRunId: first, sessionId: done.sessionId,
    });
    await runToEnd(second!);
    expect(seen[1]!.resume).toBe('conv-session-1');
    expect(seen[1]!.configDir).toBe(input.configDir);
    expect(seen[1]!.cwd).toBe(input.cwd);
  });

  it('an automation run keeps its own directories and ends with its report', async () => {
    await clearQueue();
    const automationId = ulid();
    let seen: RuntimeRunInput | null = null;
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      seen = input;
      return { ...answered('auto-session', 'Checked.'), report: { status: 'done', summary: 'Three invoices are overdue.', verification: null, risks: null, prUrl: null, branch: null, question: null } };
    }));
    const id = await queueSubjectRun({ subject: 'automation', subjectId: automationId, agentUserId: agentId, prompt: 'Chase overdue invoices', trigger: 'schedule', requestedBy: null });
    const done = await runToEnd(id!);
    expect(done).toMatchObject({ subject: 'automation', automationId, taskId: null, status: 'succeeded', summary: 'Three invoices are overdue.' });
    expect(seen!.configDir).toBe(subjectHarnessDir({ kind: 'automation', id: automationId }));
    expect(seen!.builtInTools).toBe(false);
  });

  it('a Codex agent does not run a conversation: its shell cannot be taken away', async () => {
    await clearQueue();
    const codex = await createAgent(ws.users, { name: 'Codex', runtime: 'codex' });
    let ran = false;
    restoreAdapter = setRuntimeAdapter(adapter(async () => { ran = true; return answered('x', 'x'); }, 'codex'));
    const id = await queueSubjectRun({ subject: 'conversation', subjectId: ulid(), agentUserId: codex.id, prompt: 'Hi', trigger: 'message', requestedBy: ws.users.owner!.userId });
    const done = await runToEnd(id!);
    expect(ran).toBe(false);
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/Claude Code runtime/);
  });

  it('the database holds exactly the subject\'s own id', async () => {
    const { db } = getDb();
    const base = { agentUserId: agentId, trigger: 'manual', runtime: 'claude_code', status: 'cancelled' };
    await expect(db.insert(schema.agentRuns).values({ ...base, id: ulid(), subject: 'conversation', conversationId: ulid(), taskId: ws.taskId, projectId: ws.projectId }))
      .rejects.toThrow();
    await expect(db.insert(schema.agentRuns).values({ ...base, id: ulid(), subject: 'task' })).rejects.toThrow();
    await expect(db.insert(schema.agentRuns).values({ ...base, id: ulid(), subject: 'automation' })).rejects.toThrow();
    // A row written without a subject is a task's, as every row before ORD-45 became.
    const id = ulid();
    await db.insert(schema.agentRuns).values({ ...base, id, taskId: ws.taskId, projectId: ws.projectId });
    expect((await loadRun(id)).subject).toBe('task');
  });
});

describe('claiming', () => {
  it('a conversation turn goes before task runs queued earlier', async () => {
    await clearQueue();
    const taskRun = await queueRun({ agentUserId: agentId, taskId: ws.taskId, projectId: ws.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
    expect(taskRun).toBeTruthy();
    const turn = await queueSubjectRun({ subject: 'conversation', subjectId: ulid(), agentUserId: agentId, prompt: 'Hi', trigger: 'message', requestedBy: ws.users.owner!.userId });
    const claimed = await claimRuns('priority-worker', 2);
    expect(claimed.map((r) => r.id)).toEqual([turn, taskRun]);
  });

  it('a waiting claim returns as soon as a run is queued, in process and over HTTP', async () => {
    env.agentWorkerSecret = 'test-worker-secret';
    const viaApp = async (url: string, init?: RequestInit) => app.request(url, init);
    const http = createHttpRunBackend({ apiUrl: 'http://ordi.internal:3000', secret: 'test-worker-secret', fetch: viaApp });
    for (const backend of [localRunBackend, http]) {
      await clearQueue();
      const began = Date.now();
      const claim = backend.claim('long-poll-worker', 1, { waitSeconds: 10 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const id = await queueSubjectRun({ subject: 'conversation', subjectId: ulid(), agentUserId: agentId, prompt: 'Hi', trigger: 'message', requestedBy: ws.users.owner!.userId });
      const claimed = await claim;
      expect(claimed.map((r) => r.id)).toEqual([id]);
      expect(claimed[0]).toMatchObject({ subject: 'conversation', taskId: null });
      // Woken by the queueing, not by the queue being read again after five seconds.
      expect(Date.now() - began).toBeLessThan(3_000);
    }
  });

  it('a waiting claim with nothing queued answers empty when the wait is over', async () => {
    await clearQueue();
    env.agentWorkerSecret = 'test-worker-secret';
    const viaApp = async (url: string, init?: RequestInit) => app.request(url, init);
    const http = createHttpRunBackend({ apiUrl: 'http://ordi.internal:3000', secret: 'test-worker-secret', fetch: viaApp });
    const began = Date.now();
    expect(await http.claim('long-poll-worker', 1, { waitSeconds: 1 })).toEqual([]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(900);
    // Without a wait the answer is immediate, as before.
    const again = Date.now();
    expect(await http.claim('long-poll-worker', 1)).toEqual([]);
    expect(Date.now() - again).toBeLessThan(900);
  });
});
