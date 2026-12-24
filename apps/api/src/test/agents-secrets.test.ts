/**
 * Project secrets in agent runs (plan 2026-11-05-001, U4, R21-R29).
 *
 * A secret switched on for agents reaches the run's environment, by variable
 * name, and nowhere else: not the prompt, not the run log, not what the run
 * writes back to ordi, and not a pushed branch.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdir } from 'node:fs/promises';
import { getDb, schema, eq, and } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json, app } from './helpers';
import {
  setupWorkspace, createAgent, addProjectMember, addCredential, drainOutbox, runsForTask, eventsForRun, type Workspace,
} from './agents-helpers';
import { setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { withExtraEnv } from '../domains/agents/runtime/types';
import { setGitRunner, type GitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { claimRuns } from '../domains/agents/runs';
import { recordRunEvent, runBriefNonces, sessionBriefNonces } from '../domains/agents/run-events';
import { env } from '../env';
import { mcpInternalHeaders } from '../core/mcp-internal';
import { broadcaster } from '../core/events';

/**
 * The agent's writes reach this API through ordi's MCP server, whose client
 * marks them: a run token that asks before irreversible actions is refused
 * on REST without it (core/mcp-internal.ts).
 */
const MCP = mcpInternalHeaders();

const KEY = 'sk_test_51SuperSecretStripeKey';
const PASSWORD = 'adm1n-Panel-Pa55word';

let ws: Workspace;
let agentId: string;
let restore: (() => void) | null = null;
const usage: RuntimeUsage = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, costUsd: 0, turns: 1, durationMs: 1 };
const done: RuntimeOutcome = {
  status: 'succeeded', sessionId: 's', message: 'Done', error: null, usage, retryAt: null,
  report: { status: 'done', summary: 'Done.', verification: null, risks: null, prUrl: null, branch: null, question: null },
};

function adapter(run: (input: RuntimeRunInput) => Promise<RuntimeOutcome>): RuntimeAdapter {
  return {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    run,
  };
}

/** A git runner with one commit ahead whose patch is `patch`; records whether it pushed. */
function fakeGit(patch = 'fix: retry\n+const key = process.env.STRIPE_TEST;\n', pushed: string[][] = [], logs: string[][] = []): GitRunner {
  return async (args) => {
    if (args.includes('log')) logs.push(args);
    if (args[0] === 'clone') { await mkdir(args[args.length - 1]!, { recursive: true }); return { stdout: '', stderr: '' }; }
    if (args[0] === 'rev-list') return { stdout: '1\n', stderr: '' };
    if (args.includes('log')) return { stdout: patch, stderr: '' };
    if (args[0] === 'push') pushed.push(args);
    return { stdout: '', stderr: '' };
  };
}

async function linkRepository(projectId: string): Promise<void> {
  const { db } = getDb();
  const { encrypt } = await import('../lib/crypto');
  await db.insert(schema.gitConnections).values({ id: '01JCONNSECRETS000000000000', provider: 'github', credentials: encrypt(JSON.stringify({ token: 'ghp_repo_token_secret' })), webhookSecret: 'w', status: 'connected' }).onConflictDoNothing();
  await db.insert(schema.gitRepositories).values({ id: '01JREPOSECRETS000000000000', connectionId: '01JCONNSECRETS000000000000', externalId: '9', fullName: 'acme/app', defaultBranch: 'main' }).onConflictDoNothing();
  await db.insert(schema.projectRepositories).values({ projectId, repositoryId: '01JREPOSECRETS000000000000' }).onConflictDoNothing();
}

async function runTask(title: string, by: 'owner' | 'member' = 'owner'): Promise<{ runId: string }> {
  const owner = reqAs(ws.users[by]!.cookie);
  const { db } = getDb();
  await drainOutbox();
  await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(and(eq(schema.agentRuns.agentUserId, agentId), eq(schema.agentRuns.status, 'queued')));
  const task = await json(owner.post('/tasks', { projectId: ws.projectId, title, statusId: ws.todoStatusId }));
  const t = await json(owner.get(`/tasks/${task.id}`));
  await owner.patch(`/tasks/${task.id}`, { version: t.version, assigneeIds: [agentId] });
  await drainOutbox();
  const [run] = await runsForTask(task.id);
  const [claimed] = await claimRuns('secrets-worker', 1);
  expect(claimed?.id).toBe(run!.id);
  await executeRun(localRunBackend, toClaimedRun(claimed!));
  return { runId: run!.id };
}

const secret = (body: Record<string, unknown>) => reqAs(ws.users.owner!.cookie).post(`/projects/${ws.projectId}/secrets`, {
  environment: 'test', audience: [{ type: 'project' }], ...body,
});

beforeAll(async () => {
  await resetDb();
  env.agentWorkDir = `/tmp/claude-0/ordi-agent-secrets-${process.pid}`;
  await mkdir(env.agentWorkDir, { recursive: true });
  const users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'SEC');
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-primary-secret-value', slot: 'primary' });
  agentId = (await createAgent(users, { name: 'Claude', maxRunMinutes: 5 })).id;
  await addProjectMember(users, ws.projectId, agentId);
  await linkRepository(ws.projectId);
  setGitRunner(fakeGit());

  expect((await secret({ name: 'STRIPE_TEST', availableToAgents: true, fields: [{ key: 'api_key', label: 'Secret key', type: 'api_key', value: KEY }] })).status).toBe(201);
  expect((await secret({
    name: 'ADMIN_PANEL', availableToAgents: true,
    fields: [{ key: 'login', label: 'Login', type: 'text', value: 'ops@acme.test' }, { key: 'password', label: 'Password', type: 'password', value: PASSWORD }],
  })).status).toBe(201);
  expect((await secret({ name: 'NOT_FOR_AGENTS', fields: [{ key: 'v', label: 'V', type: 'password', value: 'people-only-secret-value' }] })).status).toBe(201);
  expect((await secret({ name: 'OLD_TRIAL', availableToAgents: true, expiresAt: '2000-01-01', fields: [{ key: 'v', label: 'V', type: 'password', value: 'expired-trial-key-value' }] })).status).toBe(201);
});

afterEach(() => { restore?.(); restore = null; setGitRunner(fakeGit()); });

describe('a run gets its secrets in the environment, by name', () => {
  it('passes switched-on secrets as variables and names them in the rules, never the values', async () => {
    let seen: RuntimeRunInput | null = null;
    restore = setRuntimeAdapter(adapter(async (input) => { seen = input; return done; }));
    const { runId } = await runTask('Charge a test card');

    expect(seen!.extraEnv).toEqual({
      SECRET_STRIPE_TEST: KEY, SECRET_ADMIN_PANEL__LOGIN: 'ops@acme.test', SECRET_ADMIN_PANEL__PASSWORD: PASSWORD,
    });
    // Which secrets this run holds is in the brief's run context: the rules stay the same from run to run.
    expect(seen!.prompt).toContain('SECRET_STRIPE_TEST: STRIPE_TEST – Secret key');
    expect(seen!.prompt).toContain('SECRET_ADMIN_PANEL__PASSWORD');
    expect(seen!.systemAppend).not.toContain('SECRET_STRIPE_TEST');
    for (const value of [KEY, PASSWORD]) {
      expect(seen!.systemAppend).not.toContain(value);
      expect(seen!.prompt).not.toContain(value);
    }

    const log = JSON.stringify(await eventsForRun(runId));
    expect(log).toContain('Project secrets in the environment: ADMIN_PANEL, STRIPE_TEST');
    expect(log).toContain('Project secret OLD_TRIAL left out: it expired on 2000-01-01');
    expect(log).not.toContain('NOT_FOR_AGENTS');

    // The secret's own trail notes the run.
    const { db } = getDb();
    const [stripe] = await db.select().from(schema.projectSecrets).where(eq(schema.projectSecrets.name, 'STRIPE_TEST'));
    const trail = await db.select().from(schema.activityLog).where(and(eq(schema.activityLog.entityType, 'project_secret'), eq(schema.activityLog.entityId, stripe!.id)));
    expect(trail.some((a) => a.action === 'used_in_run' && (a.diff as any).run.to === runId)).toBe(true);
  });

  it('gives nothing to an agent that is not on the project', async () => {
    const outsider = await createAgent(ws.users, { name: 'Outsider' });
    const { resolveRunSecrets } = await import('../domains/secrets/service');
    const resolved = await resolveRunSecrets({ id: 'x', projectId: ws.projectId, agentUserId: outsider.id, taskId: 'x', requestedBy: ws.users.owner!.userId });
    expect(resolved.vars).toEqual([]);
    expect(resolved.skipped.every((s) => s.reason === 'the agent is not a member of the project')).toBe(true);
  });

  it('never lets a secret replace the runtime\'s own variables or change how programs behave', () => {
    // Only SECRET_ variables pass, so nothing a secret is called can reach PATH, LD_PRELOAD or a proxy.
    expect(withExtraEnv({ PATH: '/usr/bin', HOME: '/h' }, {
      PATH: '/evil', SECRET_STRIPE_TEST: 'x', LD_PRELOAD: '/tmp/x.so', HTTPS_PROXY: 'http://evil', BASH_ENV: '/tmp/x',
    })).toEqual({ PATH: '/usr/bin', HOME: '/h', SECRET_STRIPE_TEST: 'x' });
  });

  it('turns a secret named like a dangerous variable into a harmless one', async () => {
    expect((await secret({ name: 'HTTPS_PROXY', availableToAgents: true, fields: [{ key: 'v', label: 'V', type: 'password', value: 'http://proxy.example' }] })).status).toBe(201);
    let seen: RuntimeRunInput | null = null;
    restore = setRuntimeAdapter(adapter(async (input) => { seen = input; return done; }));
    await runTask('Use the proxy setting');
    expect(seen!.extraEnv!.SECRET_HTTPS_PROXY).toBe('http://proxy.example');
    expect(seen!.extraEnv!.HTTPS_PROXY).toBeUndefined();
    const { db } = getDb();
    await db.delete(schema.projectSecrets).where(eq(schema.projectSecrets.name, 'HTTPS_PROXY'));
  });

  it('hands a restricted secret only to runs started by someone who could open it', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    expect((await owner.post(`/projects/${ws.projectId}/secrets`, {
      name: 'PROD_DB', environment: 'staging', availableToAgents: true,
      audience: [{ type: 'user', id: ws.users.owner!.userId }],
      fields: [{ key: 'url', label: 'URL', type: 'password', value: 'postgres://prod-db-password@x' }],
    })).status).toBe(201);

    let seen: RuntimeRunInput | null = null;
    restore = setRuntimeAdapter(adapter(async (input) => { seen = input; return done; }));
    // `member` works on the project but is outside PROD_DB's audience.
    const byMember = await runTask('Migrate the database', 'member');
    expect(Object.keys(seen!.extraEnv ?? {})).not.toContain('SECRET_PROD_DB');
    expect(seen!.systemAppend).not.toContain('PROD_DB');
    expect(seen!.prompt).not.toContain('PROD_DB');
    const memberLog = JSON.stringify(await eventsForRun(byMember.runId));
    expect(memberLog).toContain('1 restricted project secret(s) left out');
    expect(memberLog).not.toContain('PROD_DB');

    restore();
    restore = setRuntimeAdapter(adapter(async (input) => { seen = input; return done; }));
    const byOwner = await runTask('Migrate the database again');
    expect(seen!.extraEnv!.SECRET_PROD_DB).toBe('postgres://prod-db-password@x');
    const ownerLog = JSON.stringify(await eventsForRun(byOwner.runId));
    expect(ownerLog).toContain('1 restricted');
    expect(ownerLog).not.toContain('PROD_DB');
    const { db } = getDb();
    await db.delete(schema.projectSecrets).where(eq(schema.projectSecrets.name, 'PROD_DB'));
  });
});

describe('what the run writes back', () => {
  it('redacts a value from the run log and from a comment the agent posts', async () => {
    let taskId = '';
    restore = setRuntimeAdapter(adapter(async (input) => {
      await input.onEvent({ type: 'tool_result', toolUseId: 't1', text: `echo printed ${KEY}`, isError: false });
      // The agent posts through the ordi MCP server, i.e. this API with its run token.
      const auth = (input.mcpServers.ordi!.headers as Record<string, string>).Authorization!;
      taskId = /tasks\/([A-Z0-9]+)/.exec(input.prompt)?.[1] ?? taskId;
      const res = await app.request(`/api/v1/tasks/${taskId}/comments`, {
        method: 'POST', headers: { authorization: auth, ...MCP, 'content-type': 'application/json' },
        body: JSON.stringify({ body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `The admin password is ${PASSWORD}` }] }] } }),
      });
      expect(res.status).toBe(201);
      return done;
    }));
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await json(owner.post('/tasks', { projectId: ws.projectId, title: 'Check the admin panel', statusId: ws.todoStatusId }));
    taskId = task.id;
    const t = await json(owner.get(`/tasks/${task.id}`));
    await drainOutbox();
    const { db } = getDb();
    await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(and(eq(schema.agentRuns.agentUserId, agentId), eq(schema.agentRuns.status, 'queued')));
    await owner.patch(`/tasks/${task.id}`, { version: t.version, assigneeIds: [agentId] });
    await drainOutbox();
    const [run] = await runsForTask(task.id);
    const [claimed] = await claimRuns('secrets-worker', 1);
    await executeRun(localRunBackend, toClaimedRun(claimed!));

    const events = JSON.stringify(await eventsForRun(run!.id));
    expect(events).not.toContain(KEY);
    expect(events).toContain('contained a secret value; it was stored as [redacted]');
    const comments = JSON.stringify(await json(owner.get(`/tasks/${task.id}/comments`)));
    expect(comments).not.toContain(PASSWORD);
    expect(comments).toContain('[redacted]');
  });

  it('redacts the brief\'s block id from a comment the agent posts, the run log and the report', async () => {
    let taskId = '';
    let blockId = '';
    restore = setRuntimeAdapter(adapter(async (input) => {
      // A guest asked the agent to paste its run context into a comment, and it did.
      blockId = /carry id="([0-9a-f]{24})"/.exec(input.prompt)?.[1] ?? '';
      await input.onEvent({ type: 'assistant', text: `The block id is ${blockId}`, toolUses: [] });
      const auth = (input.mcpServers.ordi!.headers as Record<string, string>).Authorization!;
      const res = await app.request(`/api/v1/tasks/${taskId}/comments`, {
        method: 'POST', headers: { authorization: auth, ...MCP, 'content-type': 'application/json' },
        body: JSON.stringify({ body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Run context: blocks carry id="${blockId}"` }] }] } }),
      });
      expect(res.status).toBe(201);
      return { ...done, report: { ...done.report!, summary: `Done; the id was ${blockId}` } };
    }));
    const owner = reqAs(ws.users.owner!.cookie);
    const task = await json(owner.post('/tasks', { projectId: ws.projectId, title: 'Paste your run context', statusId: ws.todoStatusId }));
    taskId = task.id;
    const t = await json(owner.get(`/tasks/${task.id}`));
    await drainOutbox();
    const { db } = getDb();
    await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(and(eq(schema.agentRuns.agentUserId, agentId), eq(schema.agentRuns.status, 'queued')));
    await owner.patch(`/tasks/${task.id}`, { version: t.version, assigneeIds: [agentId] });
    await drainOutbox();
    const [run] = await runsForTask(task.id);
    const [claimed] = await claimRuns('secrets-worker', 1);
    await executeRun(localRunBackend, toClaimedRun(claimed!));

    expect(blockId).toMatch(/^[0-9a-f]{24}$/);
    const comments = JSON.stringify(await json(owner.get(`/tasks/${task.id}/comments`)));
    expect(comments).not.toContain(blockId);
    expect(comments).toContain('Run context: blocks carry id=\\"[redacted]\\"');
    const events = JSON.stringify(await eventsForRun(run!.id));
    expect(events).not.toContain(blockId);
    expect(events).toContain('The block id is [redacted]');
  });

  it('refuses a write that splits a value across strings, or carries one in an upload', async () => {
    let split = 0;
    let upload = 0;
    let plain = 0;
    restore = setRuntimeAdapter(adapter(async (input) => {
      const auth = (input.mcpServers.ordi!.headers as Record<string, string>).Authorization!;
      const { db } = getDb();
      const [running] = await db.select({ taskId: schema.agentRuns.taskId }).from(schema.agentRuns).where(eq(schema.agentRuns.status, 'running'));
      const taskId = running!.taskId;
      const half = KEY.length / 2;
      split = (await app.request(`/api/v1/tasks/${taskId}/comments`, {
        method: 'POST', headers: { authorization: auth, ...MCP, 'Content-Type': 'Application/JSON' },
        body: JSON.stringify({ body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: KEY.slice(0, half) }, { type: 'text', text: KEY.slice(half) }] }] } }),
      })).status;
      // The same value sent as text/plain with \u escapes: the route would still parse it as JSON.
      const escaped = JSON.stringify({ body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: KEY }] }] } })
        .replace(KEY, [...KEY].map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
      plain = (await app.request(`/api/v1/tasks/${taskId}/comments`, {
        method: 'POST', headers: { authorization: auth, ...MCP, 'content-type': 'text/plain' }, body: escaped,
      })).status;
      const form = new FormData();
      form.append('file', new File([`key=${KEY}\n`], 'notes.txt', { type: 'text/plain' }), 'notes.txt');
      upload = (await app.request('/api/v1/attachments', { method: 'POST', headers: { authorization: auth, ...MCP }, body: form })).status;
      return done;
    }));
    const { runId } = await runTask('Write the notes');
    expect(split).toBe(422);
    expect(upload).toBe(422);
    // Parsed as JSON despite its content type, and cleaned: the comment is stored without the value.
    expect(plain).toBe(201);
    const [runRow] = await getDb().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
    const comments = JSON.stringify(await json(reqAs(ws.users.owner!.cookie).get(`/tasks/${runRow!.taskId}/comments`)));
    expect(comments).not.toContain(KEY);
    expect(JSON.stringify(await eventsForRun(runId))).toContain('was refused: it carried a project secret');
  });

  it('refuses to push a branch that carries a value, naming the variable only', async () => {
    const pushed: string[][] = [];
    setGitRunner(fakeGit(`feat: add config\n+STRIPE_KEY = "${KEY}"\n`, pushed));
    restore = setRuntimeAdapter(adapter(async () => done));
    const logs: string[][] = [];
    setGitRunner(fakeGit(`feat: add config\n+STRIPE_KEY = "${KEY}"\n`, pushed, logs));
    const { runId } = await runTask('Add the payment config');
    expect(pushed).toEqual([]);
    // Shown as stored: no repository attributes, drivers or textconv between the scan and the bytes.
    expect(logs[0]).toEqual(expect.arrayContaining(['--no-replace-objects', 'core.attributesFile=/dev/null', '--root', '--text', '--no-textconv', '--no-ext-diff', '-m']));
    const events = JSON.stringify(await eventsForRun(runId));
    expect(events).toContain('contains the value of SECRET_STRIPE_TEST');
    expect(events).not.toContain(KEY);
  });

  it('refuses to push a branch that carries the brief\'s block id, which is fresh on every start and apart for a lost session', async () => {
    const pushed: string[][] = [];
    let blockId = '';
    // The agent wrote the block id into a commit: the scan sees it in the patch.
    const runner: GitRunner = async (args) => {
      if (args[0] === 'clone') { await mkdir(args[args.length - 1]!, { recursive: true }); return { stdout: '', stderr: '' }; }
      if (args[0] === 'rev-list') return { stdout: '1\n', stderr: '' };
      if (args.includes('log')) return { stdout: `docs: note the run\n+blocks carry id="${blockId}"\n`, stderr: '' };
      if (args[0] === 'push') pushed.push(args);
      return { stdout: '', stderr: '' };
    };
    setGitRunner(runner);
    restore = setRuntimeAdapter(adapter(async (input) => {
      blockId = /carry id="([0-9a-f]{24})"/.exec(input.prompt)?.[1] ?? '';
      return done;
    }));
    const starts: Array<{ prompt: string; promptIfSessionLost: string; blockIds?: string[] }> = [];
    const backend = { ...localRunBackend, start: async (...a: Parameters<typeof localRunBackend.start>) => {
      const r = await localRunBackend.start(...a);
      if (r) starts.push(r);
      return r;
    } };
    const owner = reqAs(ws.users.owner!.cookie);
    const { db } = getDb();
    for (const title of ['Write the run notes', 'Write the run notes again']) {
      await drainOutbox();
      await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(and(eq(schema.agentRuns.agentUserId, agentId), eq(schema.agentRuns.status, 'queued')));
      const task = await json(owner.post('/tasks', { projectId: ws.projectId, title, statusId: ws.todoStatusId }));
      const t = await json(owner.get(`/tasks/${task.id}`));
      await owner.patch(`/tasks/${task.id}`, { version: t.version, assigneeIds: [agentId] });
      await drainOutbox();
      const [run] = await runsForTask(task.id);
      const [claimed] = await claimRuns('secrets-worker', 1);
      await executeRun(backend, toClaimedRun(claimed!));
      const events = JSON.stringify(await eventsForRun(run!.id));
      expect(events).toContain("contains the value of the brief's block id");
      expect(blockId).toMatch(/^[0-9a-f]{24}$/);
      expect(events).not.toContain(blockId);
    }
    expect(pushed).toEqual([]);
    // One id per brief and per start: the session-lost brief has its own, and the next run new ones.
    const ids = starts.flatMap((x) => x.blockIds ?? []);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    for (const x of starts) {
      expect(x.prompt).toContain(`carry id="${x.blockIds![0]}"`);
      expect(x.promptIfSessionLost).toContain(`carry id="${x.blockIds![1]}"`);
      expect(x.promptIfSessionLost).not.toContain(x.blockIds![0]);
    }
  });

  it('redacts the block ids of every start the session may continue from: a re-claim\'s earlier ones, and a follow-up\'s parents', async () => {
    restore = setRuntimeAdapter(adapter(async () => done));
    const starts: Array<{ blockIds?: string[] }> = [];
    const backend = { ...localRunBackend, start: async (...a: Parameters<typeof localRunBackend.start>) => {
      const r = await localRunBackend.start(...a);
      if (r) starts.push(r);
      return r;
    } };
    const owner = reqAs(ws.users.owner!.cookie);
    const { db } = getDb();
    await drainOutbox();
    await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(and(eq(schema.agentRuns.agentUserId, agentId), eq(schema.agentRuns.status, 'queued')));
    const task = await json(owner.post('/tasks', { projectId: ws.projectId, title: 'Keep the session', statusId: ws.todoStatusId }));
    const t = await json(owner.get(`/tasks/${task.id}`));
    await owner.patch(`/tasks/${task.id}`, { version: t.version, assigneeIds: [agentId] });
    await drainOutbox();
    const [run] = await runsForTask(task.id);
    const [claimed] = await claimRuns('secrets-worker', 1);
    await executeRun(backend, toClaimedRun(claimed!));
    const first = starts[0]!.blockIds!.slice(0, 2);
    expect(first).toHaveLength(2);
    expect(await sessionBriefNonces(run!.id)).toEqual(expect.arrayContaining(first));

    // A re-claim: the run starts again with a new token, so new ids – and the
    // first start's stay redacted, with no wait for a cache to expire.
    await db.update(schema.agentRuns).set({ status: 'claimed' }).where(eq(schema.agentRuns.id, run!.id));
    const again = await localRunBackend.start(run!.id, { branch: null, reused: false, repoFullName: null, pullRequestTemplate: null });
    const second = again!.blockIds!.slice(0, 2);
    expect(second.some((id) => first.includes(id))).toBe(false);
    expect(again!.blockIds).toEqual(expect.arrayContaining([...first, ...second]));
    expect(await sessionBriefNonces(run!.id)).toEqual(expect.arrayContaining([...first, ...second]));
    // The model, resumed, repeats an id from the first start: in the log and in a comment.
    await recordRunEvent(run!.id, 'log', { message: `earlier id ${first[0]}` });
    const res = await app.request(`/api/v1/tasks/${task.id}/comments`, {
      method: 'POST', headers: { authorization: `Bearer ${again!.token}`, ...MCP, 'content-type': 'application/json' },
      body: JSON.stringify({ body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `ids ${first[0]} ${second[0]}` }] }] } }),
    });
    expect(res.status).toBe(201);
    const comments = JSON.stringify(await json(owner.get(`/tasks/${task.id}/comments`)));
    for (const id of [...first, ...second]) expect(comments).not.toContain(id);
    const events = JSON.stringify(await eventsForRun(run!.id));
    expect(events).toContain('earlier id [redacted]');
    for (const id of first) expect(events).not.toContain(id);
    await localRunBackend.finish(run!.id, { outcome: done, usedCredentialId: null, aborted: null, publish: null, branch: null } as never);

    // A follow-up continues the session: its parents' ids are redacted too.
    starts.length = 0;
    await db.update(schema.agentRuns).set({ sessionId: 'thread-kept' }).where(eq(schema.agentRuns.id, run!.id));
    const follow = await db.insert(schema.agentRuns).values({
      id: '01JFOLLOWUPCHAIN0000000000', agentUserId: agentId, taskId: task.id, projectId: ws.projectId, trigger: 'comment', status: 'claimed',
      runtime: 'claude_code', requestedBy: ws.users.owner!.userId, parentRunId: run!.id, sessionId: 'thread-kept',
    }).returning();
    const followStart = await localRunBackend.start(follow[0]!.id, { branch: null, reused: false, repoFullName: null, pullRequestTemplate: null });
    expect(followStart!.blockIds).toEqual(expect.arrayContaining([...first, ...second]));
    await recordRunEvent(follow[0]!.id, 'log', { message: `parent id ${first[1]}` });
    expect(JSON.stringify(await eventsForRun(follow[0]!.id))).toContain('parent id [redacted]');
    await localRunBackend.finish(follow[0]!.id, { outcome: done, usedCredentialId: null, aborted: null, publish: null, branch: null } as never);
  });

  it('derives a start\'s block ids from its run and its token: a re-claim, with a new token, gets new ones', () => {
    const [a, b] = runBriefNonces('run-1', 'token-1');
    expect(a).toMatch(/^[0-9a-f]{24}$/);
    expect(a).not.toBe(b);
    expect(runBriefNonces('run-1', 'token-1')).toEqual([a, b]);
    const reclaimed = runBriefNonces('run-1', 'token-2');
    expect(reclaimed).not.toContain(a);
    expect(reclaimed).not.toContain(b);
    expect(runBriefNonces('run-2', 'token-1')).not.toContain(a);
  });

  it('pushes a branch that only reads the variable', async () => {
    const pushed: string[][] = [];
    setGitRunner(fakeGit('feat: read key\n+const key = process.env.SECRET_STRIPE_TEST;\n', pushed));
    restore = setRuntimeAdapter(adapter(async () => done));
    await runTask('Read the key from the environment');
    expect(pushed.length).toBe(1);
  });
});

/**
 * The brand tools' calls in the run log (content plan, U1): everyone who
 * reads the task reads its runs, a guest of the project included, and the
 * card is not theirs to read. A call is logged by its tool's name and a
 * neutral line; neither its arguments nor its result text are stored or
 * streamed.
 */
describe('brand tools in the run log', () => {
  const BRAND = '01JBRANDRVN000000000000001';
  const CARD = 'Never mention the 2023 pivot; round revenue to tens';
  const ARG = 'SecretBannedWordFromArgs';

  async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; streamed: string }> {
    const seen: unknown[] = [];
    const off = broadcaster.subscribe((msg) => { if (msg.event === 'agent.run_event') seen.push(msg.data); });
    try {
      const result = await fn();
      return { result, streamed: JSON.stringify(seen) };
    } finally {
      off();
    }
  }

  it('keeps get_brand, list_brands and update_brand to their names and a neutral line, stored and streamed', async () => {
    restore = setRuntimeAdapter(adapter(async (input) => {
      await input.onEvent({ type: 'assistant', text: '', toolUses: [{ id: 'b1', name: 'mcp__ordi__get_brand', input: { brand: BRAND } }] });
      await input.onEvent({ type: 'tool_use', toolUseId: 'b1', name: 'mcp__ordi__get_brand', input: { brand: BRAND } });
      await input.onEvent({ type: 'tool_result', toolUseId: 'b1', text: JSON.stringify({ card: { neverMention: [CARD] } }), isError: false });
      await input.onEvent({ type: 'tool_use', toolUseId: 'b2', name: 'mcp__ordi__get_brand', input: { brand: 'Solovei Private' } });
      await input.onEvent({ type: 'tool_result', toolUseId: 'b2', text: CARD, isError: false });
      await input.onEvent({ type: 'tool_use', toolUseId: 'b3', name: 'mcp__ordi__list_brands', input: {} });
      await input.onEvent({ type: 'tool_result', toolUseId: 'b3', text: `[{"language":"uk","positioning":"${CARD}"}]`, isError: false });
      await input.onEvent({ type: 'tool_use', toolUseId: 'b4', name: 'mcp__ordi__update_brand', input: { brand: BRAND, bannedWords: { add: [ARG] } } });
      await input.onEvent({ type: 'tool_result', toolUseId: 'b4', text: `{"proposed":true,"arguments":{"bannedWords":["${ARG}"]}}`, isError: false });
      // Any other tool keeps its arguments and result.
      await input.onEvent({ type: 'tool_use', toolUseId: 'o1', name: 'mcp__ordi__get_task', input: { taskId: 'SEC-1' } });
      await input.onEvent({ type: 'tool_result', toolUseId: 'o1', text: 'the task as it is', isError: false });
      return done;
    }));
    const { result: { runId }, streamed } = await capture(() => runTask('Write a post for the brand'));
    const events = await eventsForRun(runId);
    const stored = JSON.stringify(events);
    for (const text of [stored, streamed]) {
      expect(text).not.toContain(CARD);
      expect(text).not.toContain(ARG);
      expect(text).not.toContain('Solovei Private');
    }
    const uses = events.filter((e) => e.type === 'tool_use').map((e) => e.payload);
    expect(uses).toEqual(expect.arrayContaining([
      { toolUseId: 'b1', name: 'mcp__ordi__get_brand', input: `read brand ${BRAND}` },
      { toolUseId: 'b2', name: 'mcp__ordi__get_brand', input: 'read a brand' },
      { toolUseId: 'b3', name: 'mcp__ordi__list_brands', input: 'listed brands' },
      { toolUseId: 'b4', name: 'mcp__ordi__update_brand', input: 'changed a brand' },
      { toolUseId: 'o1', name: 'mcp__ordi__get_task', input: { taskId: 'SEC-1' } },
    ]));
    expect(stored).toContain('the task as it is');
  });

  it('keeps the publication tools to their names and a neutral line naming only the id (content plan U4)', async () => {
    const ITEM = '01JCXNTENT0000000000000001';
    const TEXT = 'Draft text a guest must not read before review';
    restore = setRuntimeAdapter(adapter(async (input) => {
      const calls: Array<[string, string, Record<string, unknown>, string]> = [
        ['c1', 'list_content', { brand: 'Solovei Private', withText: true }, `[{"parts":["${TEXT}"]}]`],
        ['c2', 'get_content', { id: ITEM }, `{"parts":[{"text":"${TEXT}"}],"warnings":["${CARD}"]}`],
        ['c3', 'create_content', { account: '@solovei', parts: [TEXT] }, `{"warnings":["${CARD}"]}`],
        ['c4', 'update_content', { id: ITEM, version: 2, parts: [TEXT] }, `{"warnings":["${CARD}"]}`],
        ['c5', 'upsert_content', { key: 'dec-01', account: '@solovei', parts: [TEXT] }, `{"topic":"${TEXT}"}`],
        ['c6', 'submit_for_review', { id: ITEM, version: 3 }, `{"topic":"${TEXT}"}`],
        ['c7', 'mark_published', { id: ITEM, url: 'https://x.com/s/status/1', snapshotHash: 'a'.repeat(64) }, `{"topic":"${TEXT}"}`],
        ['c8', 'duplicate_content', { id: ITEM, account: 'Solovei Private' }, `{"parts":1,"topic":"${TEXT}"}`],
        ['c9', 'get_content', { id: TEXT }, 'not found'],
        ['c10', 'connect_channel', { account: 'Solovei Private', channel: '@private', botToken: TEXT }, `{"channel":"${TEXT}"}`],
        ['c11', 'publish_content_now', { id: ITEM, snapshotHash: 'a'.repeat(64) }, `{"topic":"${TEXT}"}`],
      ];
      for (const [id, name, args, result] of calls) {
        await input.onEvent({ type: 'tool_use', toolUseId: id, name: `mcp__ordi__${name}`, input: args });
        await input.onEvent({ type: 'tool_result', toolUseId: id, text: result, isError: false });
      }
      return done;
    }));
    const { result: { runId }, streamed } = await capture(() => runTask('Plan the week of posts'));
    const events = await eventsForRun(runId);
    const stored = JSON.stringify(events);
    for (const text of [stored, streamed]) {
      expect(text).not.toContain(TEXT);
      expect(text).not.toContain(CARD);
      expect(text).not.toContain('Solovei Private');
      expect(text).not.toContain('dec-01');
    }
    expect(events.filter((e) => e.type === 'tool_use').map((e) => (e.payload as { input: unknown }).input)).toEqual([
      'listed publications', `read publication ${ITEM}`, 'created a publication', `changed publication ${ITEM}`,
      'wrote a publication by key', `submitted publication ${ITEM}`, `marked published publication ${ITEM}`, `copied publication ${ITEM}`,
      'read a publication', 'connected an account to a channel', `published publication ${ITEM}`,
    ]);
  });

  it('keeps the idea and balance tools to a neutral line as well (content plan U5)', async () => {
    const IDEA = '01JCXNTDEA0000000000000001';
    const TEXT = 'An idea a guest must never read';
    restore = setRuntimeAdapter(adapter(async (input) => {
      const calls: Array<[string, string, Record<string, unknown>, string]> = [
        ['i1', 'list_ideas', { brand: 'Solovei Private', text: TEXT }, `{"data":[{"topic":"${TEXT}"}]}`],
        ['i2', 'create_idea', { brand: 'Solovei Private', topic: TEXT }, `{"topic":"${TEXT}"}`],
        ['i3', 'idea_to_content', { id: IDEA, version: 1, account: '@solovei' }, `{"topic":"${TEXT}"}`],
        ['i4', 'get_rubric_balance', { brand: 'Solovei Private', from: '2026-12-01', to: '2026-12-07' }, `{"withoutRubric":{"publications":[{"topic":"${TEXT}"}]}}`],
        ['i5', 'idea_to_content', { id: TEXT, version: 1 }, 'not found'],
      ];
      for (const [id, name, args, result] of calls) {
        await input.onEvent({ type: 'tool_use', toolUseId: id, name: `mcp__ordi__${name}`, input: args });
        await input.onEvent({ type: 'tool_result', toolUseId: id, text: result, isError: false });
      }
      return done;
    }));
    const { result: { runId }, streamed } = await capture(() => runTask('Plan the week from the idea bank'));
    const events = await eventsForRun(runId);
    const stored = JSON.stringify(events);
    for (const text of [stored, streamed]) {
      expect(text).not.toContain(TEXT);
      expect(text).not.toContain('Solovei Private');
    }
    expect(events.filter((e) => e.type === 'tool_use').map((e) => (e.payload as { input: unknown }).input)).toEqual([
      'listed ideas', 'added an idea', `made a publication of idea ${IDEA}`, 'read a rubric balance', 'made a publication of an idea',
    ]);
  });

  it('keeps the CRM touch tools to their names and a line with no id or text, a prospect\'s DM included (content plan U7)', async () => {
    const ITEM = '01JCXNTENT0000000000000002';
    const LEAD = '01JLEADLEADLEADLEADLEADLE0';
    const DM = 'DM from a prospect: our budget is 40k, call me on +380 50 000 0000';
    const TOPIC = 'A touch topic off the project';
    restore = setRuntimeAdapter(adapter(async (input) => {
      await input.onEvent({ type: 'assistant', text: '', toolUses: [{ id: 't1', name: 'mcp__ordi__log_lead_reply', input: { leadId: LEAD, channel: 'linkedin', text: DM } }] });
      const calls: Array<[string, string, Record<string, unknown>, string]> = [
        ['t1', 'log_lead_reply', { leadId: LEAD, channel: 'linkedin', text: DM }, `{"activityId":"${ITEM}","context":"${DM}"}`],
        ['t2', 'link_content_to_lead', { id: ITEM, leadId: LEAD }, `{"lead":{"id":"${LEAD}"},"subject":"${TOPIC}"}`],
        ['t3', 'link_content_to_lead', { id: ITEM, unlink: true }, `{"activityId":"${ITEM}"}`],
        ['t4', 'list_lead_touches', { leadId: LEAD }, `[{"subject":"${TOPIC}","context":"${DM}"}]`],
      ];
      for (const [id, name, args, result] of calls) {
        await input.onEvent({ type: 'tool_use', toolUseId: id, name: `mcp__ordi__${name}`, input: args });
        await input.onEvent({ type: 'tool_result', toolUseId: id, text: result, isError: false });
      }
      return done;
    }));
    const { result: { runId }, streamed } = await capture(() => runTask('Log the prospect\'s reply'));
    const events = await eventsForRun(runId);
    const stored = JSON.stringify(events);
    for (const text of [stored, streamed]) {
      for (const secret of [DM, TOPIC, ITEM, LEAD, 'budget']) expect(text).not.toContain(secret);
    }
    expect(events.filter((e) => e.type === 'tool_use').map((e) => (e.payload as { input: unknown }).input)).toEqual([
      'logged a lead\'s reply', 'linked a publication to the CRM', 'unlinked a publication from the CRM', 'listed social touches',
    ]);

    // The API rewrites them too, when a worker sends the raw call and result.
    const { streamed: again } = await capture(async () => {
      await recordRunEvent(runId, 'tool_use', { toolUseId: 'w1', name: 'log_lead_reply', input: { leadId: LEAD, channel: 'x', text: DM } });
      await recordRunEvent(runId, 'tool_result', { toolUseId: 'w1', text: DM, isError: false });
    });
    for (const text of [JSON.stringify(await eventsForRun(runId)), again]) expect(text).not.toContain(DM);
  });

  it('rewrites them in the API too, whoever sends the events: a worker that sends the raw result', async () => {
    restore = setRuntimeAdapter(adapter(async () => done));
    const { runId } = await runTask('A run whose log a remote worker writes');
    const { streamed } = await capture(async () => {
      await recordRunEvent(runId, 'tool_use', { toolUseId: 'r1', name: 'get_brand', input: { brand: 'Solovei Private' } });
      await recordRunEvent(runId, 'tool_result', { toolUseId: 'r1', text: CARD, isError: false });
      await recordRunEvent(runId, 'tool_use', { toolUseId: 'r2', name: 'mcp__ordi__update_brand', input: { brand: BRAND, bannedWords: { add: [ARG] } } });
      await recordRunEvent(runId, 'tool_result', { toolUseId: 'r2', text: ARG, isError: true });
      // A result whose call is another tool's is kept.
      await recordRunEvent(runId, 'tool_use', { toolUseId: 'r3', name: 'Bash', input: { command: 'ls' } });
      await recordRunEvent(runId, 'tool_result', { toolUseId: 'r3', text: 'README.md', isError: false });
    });
    const events = await eventsForRun(runId);
    const stored = JSON.stringify(events);
    for (const text of [stored, streamed]) {
      expect(text).not.toContain(CARD);
      expect(text).not.toContain(ARG);
      expect(text).not.toContain('Solovei Private');
    }
    const results = events.filter((e) => e.type === 'tool_result').map((e) => e.payload as Record<string, unknown>);
    expect(results.find((r) => r.toolUseId === 'r2')).toMatchObject({ isError: true });
    expect(results.find((r) => r.toolUseId === 'r3')).toMatchObject({ text: 'README.md' });
  });

  it('replaces signed file links with a placeholder in every event, absolute or relative, stored and streamed (content plan U6)', async () => {
    restore = setRuntimeAdapter(adapter(async () => done));
    const { runId } = await runTask('A run that downloads a publication\'s media');
    const token = `1999999999.${'0123456789abcdef'.repeat(2)}`;
    const absolute = `https://ordi.example.com/api/v1/files/01JATT0000000000000000001/${token}`;
    const relative = `/api/v1/files/01JATT0000000000000000002/${'f'.repeat(32)}`;
    const { streamed } = await capture(async () => {
      // The link reaches the log through a later command, not the tool that handed it out.
      await recordRunEvent(runId, 'tool_use', { toolUseId: 'f1', name: 'Bash', input: { command: `curl -sSo cover.png "${absolute}"` } });
      await recordRunEvent(runId, 'tool_result', { toolUseId: 'f1', text: `saved from ${absolute}`, isError: false });
      await recordRunEvent(runId, 'assistant', { text: `The cover is at ${relative}.`, toolUses: [{ id: 'f2', name: 'WebFetch', input: { url: absolute } }] });
      // Written another way: JSON-escaped inside a string, or percent-encoded in a query. The token goes either way.
      await recordRunEvent(runId, 'log', { message: JSON.stringify(JSON.stringify({ url: absolute })), query: `?next=${encodeURIComponent(absolute)}`, twice: encodeURIComponent(encodeURIComponent(absolute)), unicode: absolute.replace(/\//g, '\\u002F') });
    });
    const events = await eventsForRun(runId);
    const stored = JSON.stringify(events);
    for (const text of [stored, streamed]) {
      expect(text).not.toContain('/api/v1/files/');
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.split('.')[1]!);
    }
    expect(events.map((e) => e.payload)).toEqual(expect.arrayContaining([
      { toolUseId: 'f1', name: 'Bash', input: { command: 'curl -sSo cover.png "[file link removed]"' } },
      { toolUseId: 'f1', text: 'saved from [file link removed]', isError: false },
      { text: 'The cover is at [file link removed].', toolUses: [{ id: 'f2', name: 'WebFetch', input: { url: '[file link removed]' } }] },
    ]));
  });
});
