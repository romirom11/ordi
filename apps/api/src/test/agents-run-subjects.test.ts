/**
 * Runs that belong to a conversation or an automation (plan 2026-11-28-001,
 * U3, R10-R16): such a run has no task, no repository and no built-in
 * tools, keeps its session per subject, goes before task runs in the claim,
 * and a claim that waits returns as soon as a run is queued.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDb, schema, eq, and, inArray } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, app } from './helpers';
import { setupWorkspace, createAgent, addProjectMember, addCredential, drainOutbox, eventsForRun, type Workspace } from './agents-helpers';
import { AUTOMATION_REPORT_SCHEMA, setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { cleanupWorkspace, setGitRunner, scratchDir, subjectDir, subjectHarnessDir, taskDir, type GitRunner } from '../domains/agents/workspace';
import { executeRun, inFlightRunIds, pruneSessions, setWorkerTestHooks } from '../workers/agent-runs';
import { agentActor, claim as serviceClaim, localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { createHttpRunBackend } from '../domains/agents/run-backend-http';
import { SUPPORTED_RUN_SUBJECTS, type ClaimedRun, type RunBackend } from '../domains/agents/run-backend';
import * as runsModule from '../domains/agents/runs';
import { cancelRun, claimRuns, loadRun, queueRun, queueSubjectRun, retryRun } from '../domains/agents/runs';
import { env } from '../env';

let ws: Workspace;
let workDir: string;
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
  const [claimed] = await claimRuns('subject-worker', 1, SUPPORTED_RUN_SUBJECTS);
  expect(claimed?.id).toBe(runId);
  await executeRun(localRunBackend, toClaimedRun(claimed!));
  return loadRun(runId);
}

beforeAll(async () => {
  await resetDb();
  workDir = await mkdtemp(join(tmpdir(), 'ordi-agent-subjects-'));
  env.agentWorkDir = workDir;
  const users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'SUB');
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-primary-secret-value', slot: 'primary' });
  const agent = await createAgent(users, { name: 'Assistant', maxRunMinutes: 5, concurrency: 3 });
  agentId = agent.id;
  await addProjectMember(users, ws.projectId, agent.id);
  setGitRunner(recordingGit);
});

afterEach(() => { restoreAdapter?.(); restoreAdapter = null; gitCalls.length = 0; vi.restoreAllMocks(); setWorkerTestHooks(null); setGitRunner(recordingGit); });

afterAll(async () => { await rm(workDir, { recursive: true, force: true }); });

const viaApp = async (url: string, init?: RequestInit) => app.request(url, init);
function httpBackend() {
  env.agentWorkerSecret = 'test-worker-secret';
  return createHttpRunBackend({ apiUrl: 'http://ordi.internal:3000', secret: 'test-worker-secret', fetch: viaApp });
}

function queueTurn(conversationId = ulid()) {
  return queueSubjectRun({ subject: 'conversation', subjectId: conversationId, agentUserId: agentId, prompt: 'Hi', trigger: 'message', requestedBy: ws.users.owner!.userId });
}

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
    // The automation the run belongs to (ORD-48): its limits and its brief.
    const automationId = ulid();
    await getDb().db.insert(schema.agentAutomations).values({
      id: automationId, name: 'Overdue chase', ownerId: ws.users.owner!.userId, runAs: 'agent', agentUserId: agentId,
      instruction: 'Chase overdue invoices', trigger: { type: 'schedule', schedule: { kind: 'interval', minutes: 60 } }, enabled: false, maxTurns: 7,
    });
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
    expect(seen!.reportSchema).toBe(AUTOMATION_REPORT_SCHEMA);
    expect(seen!.maxTurns).toBe(7);
    expect(seen!.prompt).toMatch(/^<ordi_automation>[\s\S]*Chase overdue invoices$/);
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
    const refused = { code: '23514', constraint_name: 'agent_runs_subject_check' };
    await expect(db.insert(schema.agentRuns).values({ ...base, id: ulid(), subject: 'conversation', conversationId: ulid(), taskId: ws.taskId, projectId: ws.projectId }))
      .rejects.toMatchObject(refused);
    await expect(db.insert(schema.agentRuns).values({ ...base, id: ulid(), subject: 'task' })).rejects.toMatchObject(refused);
    await expect(db.insert(schema.agentRuns).values({ ...base, id: ulid(), subject: 'automation' })).rejects.toMatchObject(refused);
    await expect(db.insert(schema.agentRuns).values({ ...base, id: ulid(), subject: 'meeting', conversationId: ulid() })).rejects.toMatchObject(refused);
    // A row written without a subject is a task's, as every row before ORD-45 became.
    const id = ulid();
    await db.insert(schema.agentRuns).values({ ...base, id, taskId: ws.taskId, projectId: ws.projectId });
    expect((await loadRun(id)).subject).toBe('task');
  });
});

describe('subject ids', () => {
  it('a conversation or automation id that is not a ULID names no directory and queues no run', async () => {
    for (const id of ['../tasks/x', 'a/b', '', '01JABC']) {
      await expect(queueSubjectRun({ subject: 'conversation', subjectId: id, agentUserId: agentId, prompt: 'Hi', trigger: 'message', requestedBy: null }))
        .rejects.toMatchObject({ code: 'validation_error' });
      expect(() => subjectDir({ kind: 'automation', id })).toThrow(/Not a automation id/);
    }
    const id = ulid();
    expect(subjectDir({ kind: 'conversation', id })).toBe(join(workDir, 'conversations', id));
  });
});

describe('automations', () => {
  it('hold one active run each', async () => {
    await clearQueue();
    const automationId = ulid();
    const queue = () => queueSubjectRun({ subject: 'automation', subjectId: automationId, agentUserId: agentId, prompt: 'Weekly review', trigger: 'schedule', requestedBy: null });
    expect(await queue()).toBeTruthy();
    expect(await queue()).toBeNull();
  });
});

describe('the worker', () => {
  it('a run that names no subject fails and gives its slot back', async () => {
    const failed: { runId: string; error: string }[] = [];
    const backend = {
      ...localRunBackend,
      touch: async () => {}, event: async () => {},
      prepare: async () => { throw new Error('prepare must not be reached'); },
      fail: async (runId: string, error: string) => { failed.push({ runId, error }); },
    } as RunBackend;
    const broken: ClaimedRun = {
      id: 'broken-run', subject: 'conversation', taskId: null, projectId: null, conversationId: null, automationId: null,
      agentUserId: agentId, trigger: 'message', sessionId: null, branch: null, prUrl: null, commentId: null,
    };
    await expect(executeRun(backend, broken)).resolves.toBeUndefined();
    expect(failed).toEqual([{ runId: 'broken-run', error: expect.stringMatching(/names no conversation/) }]);
    expect(inFlightRunIds()).not.toContain('broken-run');
  });

  /** A project of its own with a repository, so preparing a run clones into the checkout. */
  let repoProject: Workspace | null = null;
  async function projectWithRepository(): Promise<Workspace> {
    if (repoProject) return repoProject;
    const { db } = getDb();
    const { encrypt } = await import('../lib/crypto');
    const other = await setupWorkspace(ws.users, 'CLN');
    await addProjectMember(ws.users, other.projectId, agentId);
    await db.insert(schema.gitConnections).values({ id: '01JCNNC1EANVP000000000000A', provider: 'github', credentials: encrypt(JSON.stringify({ token: 'ghp_cleanup_token_secret' })), webhookSecret: 'w', status: 'connected' });
    await db.insert(schema.gitRepositories).values({ id: '01JREP0C1EANVP00000000000A', connectionId: '01JCNNC1EANVP000000000000A', externalId: '2', fullName: 'acme/cleanup', defaultBranch: 'main' });
    await db.insert(schema.projectRepositories).values({ projectId: other.projectId, repositoryId: '01JREP0C1EANVP00000000000A' });
    repoProject = other;
    return other;
  }

  /** A promise and the function that settles it. */
  function gate<T = void>() {
    let open!: (value: T) => void;
    const opened = new Promise<T>((resolve) => { open = resolve; });
    return { opened, open };
  }

  it('a run queued while the previous run cleans up the checkout waits for the cleanup before it prepares', async () => {
    await clearQueue();
    const project = await projectWithRepository();
    const order: string[] = [];
    const problems: unknown[] = [];
    const nextCloned = gate();
    let cleanupStarted = false;
    setGitRunner(async (args) => {
      if (args[0] === 'clone') {
        order.push('clone');
        if (cleanupStarted) nextCloned.open();
      }
      return { stdout: '', stderr: '' };
    });
    restoreAdapter = setRuntimeAdapter(adapter(async () => answered('cleanup-session', 'Done.')));
    const nextWaiting = gate();
    let nextRunId: string | null = null;
    let next: Promise<void> | null = null;
    setWorkerTestHooks({
      waiting: (runId) => { if (runId === nextRunId) { order.push('next waits'); nextWaiting.open(); } },
      cleanup: async (taskId, opts) => {
        if (next) return cleanupWorkspace(taskId, opts);
        cleanupStarted = true;
        order.push('cleanup started');
        try {
          // The next run on the task is queued and claimed while this one is still cleaning up.
          nextRunId = await queueRun({ agentUserId: agentId, taskId: project.taskId, projectId: project.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
          const [claimed] = await claimRuns('cleanup-worker', 1, SUPPORTED_RUN_SUBJECTS);
          if (claimed?.id !== nextRunId) problems.push(`claimed ${claimed?.id}, not ${nextRunId}`);
          next = executeRun(localRunBackend, toClaimedRun(claimed!));
          // Until the next run either waits or (without the wait) clones.
          await Promise.race([nextWaiting.opened, nextCloned.opened]);
        } catch (e) {
          problems.push(e);
        }
        await cleanupWorkspace(taskId, opts);
        order.push('cleanup done');
      },
    });

    const first = await queueRun({ agentUserId: agentId, taskId: project.taskId, projectId: project.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
    await runToEnd(first!);
    await next;
    expect(problems).toEqual([]);
    expect(order).toEqual(['clone', 'cleanup started', 'next waits', 'cleanup done', 'clone']);
  });

  it('a retry after a cancel during a slow prepare waits until the cancelled run has cleaned up', async () => {
    await clearQueue();
    const project = await projectWithRepository();
    const order: string[] = [];
    let retryId: string | null = null;
    const retryCloned = gate();
    setGitRunner(async (args) => {
      if (args[0] === 'clone') {
        order.push('clone');
        if (retryId && order.includes('retry waits') === false) retryCloned.open();
      }
      return { stdout: '', stderr: '' };
    });
    restoreAdapter = setRuntimeAdapter(adapter(async () => answered('retry-session', 'Done.')));
    const retryWaiting = gate();
    setWorkerTestHooks({
      waiting: (runId) => { if (runId === retryId) { order.push('retry waits'); retryWaiting.open(); } },
      cleanup: async (taskId, opts) => { await cleanupWorkspace(taskId, opts); order.push('cleanup'); },
    });
    const preparing = gate();
    const release = gate();
    const firstId = await queueRun({ agentUserId: agentId, taskId: project.taskId, projectId: project.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
    const slowPrepare: RunBackend = {
      ...localRunBackend,
      prepare: async (id) => {
        if (id === firstId) { preparing.open(); await release.opened; }
        return localRunBackend.prepare(id);
      },
    };
    const [claimed] = await claimRuns('cancel-worker', 1, SUPPORTED_RUN_SUBJECTS);
    expect(claimed?.id).toBe(firstId);
    const first = executeRun(slowPrepare, toClaimedRun(claimed!));
    await preparing.opened;
    // Cancelled while it prepares: the run ends in the database at once, and a retry is queued.
    const owner = await agentActor(ws.users.owner!.userId);
    await cancelRun(owner, firstId!);
    retryId = (await retryRun(owner, firstId!)).id;
    const [again] = await claimRuns('cancel-worker', 1, SUPPORTED_RUN_SUBJECTS);
    expect(again?.id).toBe(retryId);
    const retry = executeRun(localRunBackend, toClaimedRun(again!));
    await Promise.race([retryWaiting.opened, retryCloned.opened]);
    release.open();
    await first;
    await retry;
    // The cancelled run still prepares its checkout and cleans it up; only then does the retry clone.
    expect(order).toEqual(['retry waits', 'clone', 'cleanup', 'clone', 'cleanup']);
    expect((await loadRun(retryId!)).status).toBe('succeeded');
  });

  it('a run whose predecessor never finishes cleaning up fails with the reason', async () => {
    await clearQueue();
    const project = await projectWithRepository();
    restoreAdapter = setRuntimeAdapter(adapter(async () => answered('hung-session', 'Done.')));
    const stuck = gate();
    let next: Promise<void> | null = null;
    let nextId: string | null = null;
    setWorkerTestHooks({
      holdWaitMs: 200,
      cleanup: async (taskId, opts) => {
        if (next) return cleanupWorkspace(taskId, opts);
        nextId = await queueRun({ agentUserId: agentId, taskId: project.taskId, projectId: project.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
        const [claimed] = await claimRuns('hung-worker', 1, SUPPORTED_RUN_SUBJECTS);
        next = executeRun(localRunBackend, toClaimedRun(claimed!));
        await next;
        stuck.open();
      },
    });
    const first = await queueRun({ agentUserId: agentId, taskId: project.taskId, projectId: project.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
    await runToEnd(first!);
    await stuck.opened;
    const failed = await loadRun(nextId!);
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe('The previous run in this directory has not finished within 0 seconds; retry the run');
  });

  /**
   * A backend with no database behind it: every run is one task's, of one
   * agent, so they all queue for one checkout. What it is asked is recorded.
   */
  function queueBackend(taskId: string, opts: { cancelled?: Set<string> } = {}) {
    const calls: string[] = [];
    const backend: RunBackend = {
      apiBase: () => 'http://127.0.0.1:1/api/v1',
      heartbeat: async () => {}, claim: async () => [], touch: async () => {}, progress: async () => {}, event: async () => {},
      repository: async () => null, prunableAgentDirs: async (dirs) => dirs.map(() => false), saveCredential: async () => {},
      cancelRequested: async (id) => opts.cancelled?.has(id) ?? false,
      prepare: async (id) => {
        calls.push(`prepare ${id}`);
        return {
          run: claimedFor(id, taskId), subject: 'task', runtime: 'claude_code',
          profile: { model: null, maxTurns: 5, maxRunMinutes: 5, maxBudgetUsd: null, completionCategory: 'in_review', instructions: '' },
          agent: { id: agentId, name: 'Assistant', email: 'a@example.com' },
          task: { id: taskId, number: 1, title: 'Queue', description: '' }, project: { id: ulid(), key: 'QUE', name: 'Queue' },
          connectors: [], credentials: [{ id: 'cred', kind: 'api_key', secret: 'sk-ant-queue-secret-value', provider: 'anthropic', baseUrl: null }],
          secrets: [], repo: null, taskUrl: '',
        };
      },
      start: async () => ({ token: 'ordi_queue_token_value', prompt: 'Go', promptIfSessionLost: 'Go', systemAppend: '', blockIds: [] }),
      park: async (id) => { calls.push(`park ${id}`); },
      finish: async (id) => { calls.push(`finish ${id}`); },
      fail: async (id, error) => { calls.push(`fail ${id}: ${error}`); },
    };
    return { backend, calls };
  }

  function claimedFor(id: string, taskId: string): ClaimedRun {
    return {
      id, subject: 'task', taskId, projectId: ulid(), conversationId: null, automationId: null,
      agentUserId: agentId, trigger: 'manual', sessionId: null, branch: 'queue-branch', prUrl: null, commentId: null,
    };
  }

  it('runs waiting for one checkout go one at a time, in the order they came', async () => {
    const taskId = ulid();
    const { backend, calls } = queueBackend(taskId);
    const inRuntime = new Map([['A', gate()], ['B', gate()], ['C', gate()]]);
    const finishRuntime = new Map([['A', gate()], ['B', gate()], ['C', gate()]]);
    let current = '';
    restoreAdapter = setRuntimeAdapter(adapter(async (input) => {
      const id = input.prompt === 'Go' ? current : '';
      inRuntime.get(id)!.open();
      await finishRuntime.get(id)!.opened;
      return answered(`${id}-session`, 'Done.');
    }));
    const waiting = new Map([['B', gate()], ['C', gate()]]);
    const cleanupOf = new Map([['A', gate()], ['B', gate()], ['C', gate()]]);
    const order = ['A', 'B', 'C'];
    let cleaned = 0;
    setWorkerTestHooks({
      waiting: (runId) => { calls.push(`waits ${runId}`); waiting.get(runId)?.open(); },
      cleanup: async () => {
        const id = order[cleaned++]!;
        calls.push(`cleanup ${id}`);
        await cleanupOf.get(id)!.opened;
        calls.push(`cleaned ${id}`);
      },
    });
    // A takes the checkout and is inside its run.
    current = 'A';
    const a = executeRun(backend, claimedFor('A', taskId));
    await inRuntime.get('A')!.opened;
    // B, then C, come for the same checkout and wait.
    const b = executeRun(backend, claimedFor('B', taskId));
    await waiting.get('B')!.opened;
    const c = executeRun(backend, claimedFor('C', taskId));
    await waiting.get('C')!.opened;
    // A lets go: B prepares and runs; C still waits.
    current = 'B';
    finishRuntime.get('A')!.open();
    cleanupOf.get('A')!.open();
    await inRuntime.get('B')!.opened;
    expect(calls).not.toContain('prepare C');
    finishRuntime.get('B')!.open();
    // B's cleanup holds the checkout: C still waits until it ends.
    await vi.waitFor(() => expect(calls).toContain('cleanup B'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).not.toContain('prepare C');
    current = 'C';
    cleanupOf.get('B')!.open();
    await inRuntime.get('C')!.opened;
    finishRuntime.get('C')!.open();
    cleanupOf.get('C')!.open();
    await Promise.all([a, b, c]);
    expect(calls).toEqual([
      'prepare A', 'waits B', 'waits C', 'finish A', 'cleanup A', 'cleaned A',
      'prepare B', 'finish B', 'cleanup B', 'cleaned B',
      'prepare C', 'finish C', 'cleanup C', 'cleaned C',
    ]);
  });

  it('a run cancelled while it waited for the checkout prepares nothing', async () => {
    const taskId = ulid();
    const cancelled = new Set<string>();
    const { backend, calls } = queueBackend(taskId, { cancelled });
    const release = gate();
    const inRuntime = gate();
    restoreAdapter = setRuntimeAdapter(adapter(async () => { inRuntime.open(); await release.opened; return answered('a', 'Done.'); }));
    const bWaits = gate();
    setWorkerTestHooks({ waiting: () => bWaits.open(), cleanup: async () => { calls.push('cleanup'); } });
    const a = executeRun(backend, claimedFor('A', taskId));
    await inRuntime.opened;
    const b = executeRun(backend, claimedFor('B', taskId));
    await bWaits.opened;
    cancelled.add('B');
    release.open();
    await Promise.all([a, b]);
    expect(calls).toEqual(['prepare A', 'finish A', 'cleanup']);
    expect(inFlightRunIds()).not.toContain('B');
  });

  it('a run claimed again while its own earlier execution still holds the checkout is not failed when the wait runs out', async () => {
    const taskId = ulid();
    const { backend, calls } = queueBackend(taskId);
    const release = gate();
    const inRuntime = gate();
    restoreAdapter = setRuntimeAdapter(adapter(async () => { inRuntime.open(); await release.opened; return answered('a', 'Done.'); }));
    setWorkerTestHooks({ holdWaitMs: 100, cleanup: async () => { calls.push('cleanup'); } });
    const first = executeRun(backend, claimedFor('A', taskId));
    await inRuntime.opened;
    // The same run id again: a park that came due, or a re-claim after the sweep.
    await executeRun(backend, claimedFor('A', taskId));
    expect(calls).toEqual(['prepare A']);
    release.open();
    await first;
    expect(calls).toEqual(['prepare A', 'finish A', 'cleanup']);
  });

  it('prunes old conversation and automation directories with the task ones', async () => {
    const old = new Date(Date.now() - 40 * 86_400_000);
    // A task directory with only the old shared harness in it: the harness goes, then the empty directory.
    const dirs = [taskDir(ulid()), subjectDir({ kind: 'conversation', id: ulid() }), subjectDir({ kind: 'automation', id: ulid() })];
    const fresh = subjectDir({ kind: 'conversation', id: ulid() });
    for (const dir of [...dirs, fresh]) await mkdir(join(dir, 'harness'), { recursive: true });
    for (const dir of dirs) await utimes(dir, old, old);
    expect(await pruneSessions(localRunBackend)).toBeGreaterThanOrEqual(3);
    for (const dir of dirs) await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(fresh)).isDirectory()).toBe(true);
  });
});

describe('claiming', () => {
  it('a worker that names no subjects gets task runs only, in process and over HTTP', async () => {
    await clearQueue();
    const turn = await queueTurn();
    expect(await claimRuns('old-worker', 5)).toEqual([]);
    expect(await localRunBackend.claim('old-worker', 5)).toEqual([]);
    // A worker from before ORD-45: its claim body has no subjects.
    env.agentWorkerSecret = 'test-worker-secret';
    const res = await app.request('http://ordi.internal:3000/api/v1/agent-worker/claim', {
      method: 'POST', headers: { authorization: 'Bearer test-worker-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ workerId: 'old-worker', limit: 5 }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown[] }).data).toEqual([]);
    expect((await loadRun(turn!)).status).toBe('queued');
    // This worker build names them all.
    const claimed = await httpBackend().claim('new-worker', 5, { subjects: SUPPORTED_RUN_SUBJECTS });
    expect(claimed.map((r) => r.id)).toEqual([turn]);
  });

  it('a longer wait than the cap is held to it, not refused', async () => {
    await clearQueue();
    const turn = await queueTurn();
    env.agentWorkerSecret = 'test-worker-secret';
    const res = await app.request('http://ordi.internal:3000/api/v1/agent-worker/claim?wait=999', {
      method: 'POST', headers: { authorization: 'Bearer test-worker-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ workerId: 'eager-worker', limit: 1, subjects: SUPPORTED_RUN_SUBJECTS }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { id: string }[] }).data.map((r) => r.id)).toEqual([turn]);
  });

  it('a claim whose worker hung up while it claimed puts the runs back', async () => {
    await clearQueue();
    const turn = await queueTurn();
    const before = await loadRun(turn!);
    const hangUp = new AbortController();
    const real = runsModule.claimRuns;
    vi.spyOn(runsModule, 'claimRuns').mockImplementation(async (...args) => {
      const rows = await real(...args);
      hangUp.abort();
      return rows;
    });
    expect(await serviceClaim('gone-worker', 1, { subjects: SUPPORTED_RUN_SUBJECTS, signal: hangUp.signal, waitSeconds: 5 })).toEqual([]);
    const after = await loadRun(turn!);
    expect(after).toMatchObject({ status: 'queued', workerId: null, claimedAt: null, attempts: before.attempts });
    vi.restoreAllMocks();
    // A claim that has already been hung up claims nothing at all.
    const gone = new AbortController();
    gone.abort();
    expect(await serviceClaim('gone-worker', 1, { subjects: SUPPORTED_RUN_SUBJECTS, signal: gone.signal })).toEqual([]);
    expect((await loadRun(turn!)).status).toBe('queued');
  });

  it('a conversation turn goes before task runs queued earlier', async () => {
    await clearQueue();
    const taskRun = await queueRun({ agentUserId: agentId, taskId: ws.taskId, projectId: ws.projectId, trigger: 'manual', requestedBy: ws.users.owner!.userId });
    expect(taskRun).toBeTruthy();
    const turn = await queueSubjectRun({ subject: 'conversation', subjectId: ulid(), agentUserId: agentId, prompt: 'Hi', trigger: 'message', requestedBy: ws.users.owner!.userId });
    const claimed = await claimRuns('priority-worker', 2, SUPPORTED_RUN_SUBJECTS);
    expect(claimed.map((r) => r.id)).toEqual([turn, taskRun]);
  });

  it('a waiting claim returns as soon as a run is queued, in process and over HTTP', async () => {
    for (const backend of [localRunBackend, httpBackend()]) {
      await clearQueue();
      const began = Date.now();
      const claim = backend.claim('long-poll-worker', 1, { waitSeconds: 10, subjects: SUPPORTED_RUN_SUBJECTS });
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
    const http = httpBackend();
    const began = Date.now();
    expect(await http.claim('long-poll-worker', 1, { waitSeconds: 1 })).toEqual([]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(900);
    // Without a wait the answer is immediate, as before.
    const again = Date.now();
    expect(await http.claim('long-poll-worker', 1)).toEqual([]);
    expect(Date.now() - again).toBeLessThan(900);
  });
});
