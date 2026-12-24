/**
 * What a run sent back to its own pull request starts from and pushes (plan
 * 2026-12-24-001, U3, KD6, R28): the worker, the workspace and git for real,
 * against local bare repositories. The model is a function that works in the
 * checkout, and the pull request and its review are rows.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { getDb, schema, eq, and, asc } from '@ordi/db';
import { env } from '../env';
import { encrypt } from '../lib/crypto';
import { resolveRepository } from '../domains/agents/repository';
import { checkoutDir, keptDir, pruneTaskDirs, setGitRunner, taskAgentDir } from '../domains/agents/workspace';
import { claim, localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { claimRuns } from '../domains/agents/runs';
import type { RunBackend } from '../domains/agents/run-backend';
import { executeRun } from '../workers/agent-runs';
import { setRuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput } from '../domains/agents/runtime';
import { considerFollowUp, roundsUsed } from '../domains/reviews/follow-ups';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, addProjectMember, createAgent, drainOutbox, eventsForRun, type Users } from './agents-helpers';
import { finding } from './review-helpers';

const { agentRuns, gitPullRequests, pullRequestReviews, projectRepositories, gitConnections } = schema;
const db = () => getDb().db;
const exec = promisify(execFile);
const SECRET = 'only-the-owner-may-read-this-9f3a';

let users: Users;
let coder: { id: string };
let root: string;
let web: { id: string };
let restore: (() => void) | null = null;
const repos: Record<'first' | 'second', { id: string; bare: string; connection: string }> = {} as never;
const as = (key: string) => reqAs(users[key]!.cookie);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, {
    cwd, env: { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
  return stdout.trim();
}
const commit = async (cwd: string, file: string, text: string, message = `add ${file}`) => {
  await writeFile(join(cwd, file), text);
  await git(cwd, 'add', '--', file);
  await git(cwd, 'commit', '-m', message);
};

// ── The agent: what each of its runs does, in order ──

type Work = (cwd: string, input: RuntimeRunInput) => Promise<Partial<RuntimeOutcome> | void>;
let works: Work[] = [];
let inputs: RuntimeRunInput[] = [];
const adds = (file: string, text = `${file}\n`): Work => (cwd) => commit(cwd, file, text);
const nothing: Work = async () => {};

async function runNext(backend: RunBackend = localRunBackend) {
  const [run] = await claimRuns('checkout-worker', 1, ['task']);
  expect(run, 'a run is due').toBeTruthy();
  await executeRun(backend, toClaimedRun(run!));
  const [after] = await db().select().from(agentRuns).where(eq(agentRuns.id, run!.id));
  return after!;
}

// ── The task, its pull request and a review of it ──

interface Pr { id: string; taskId: string; branch: string; bare: string }
const tip = (pr: Pr) => git(pr.bare, 'rev-parse', pr.branch);
const files = async (pr: Pr) => (await git(pr.bare, 'ls-tree', '-r', '--name-only', pr.branch)).split('\n');
const place = (pr: Pr) => ({ taskId: pr.taskId, agentUserId: coder.id });
const row = async (id: string) => (await db().select().from(gitPullRequests).where(eq(gitPullRequests.id, id)))[0]!;
const lastReview = async (pr: Pr) => (await db().select().from(pullRequestReviews).where(eq(pullRequestReviews.pullRequestId, pr.id)).orderBy(asc(pullRequestReviews.createdAt))).at(-1)!;
const exists = (path: string) => stat(path).then(() => true, () => false);
const kept = (pr: Pr) => readdir(keptDir(place(pr))).catch(() => [] as string[]);

let number = 0;
async function opened(where: 'first' | 'second' = 'first'): Promise<Pr> {
  number += 1;
  const task = await json(as('owner').post('/tasks', { projectId: web.id, title: `Change ${number}` }));
  expect((await as('owner').patch(`/tasks/${task.id}`, { version: task.version, assigneeIds: [coder.id] })).status).toBe(200);
  await drainOutbox();
  works = [adds('first.txt')];
  const run = await runNext();
  expect(run).toMatchObject({ status: 'succeeded' });
  const id = ulid();
  const pr = { id, taskId: task.id, branch: run.branch!, bare: repos[where].bare };
  await db().insert(gitPullRequests).values({
    id, repositoryId: repos[where].id, number, headRef: pr.branch, headSha: await tip(pr), url: `https://forge.test/pull/${number}`, openedRunId: run.id, headRunId: run.id,
  });
  await drainOutbox();
  return pr;
}
/** The forge has told of what is on the branch now. */
const told = async (pr: Pr, by: { id: string } | null) => db().update(gitPullRequests).set({ headSha: await tip(pr), headRunId: by?.id ?? null }).where(eq(gitPullRequests.id, pr.id));
/** A finished review of the head ordi knows, with one finding, and what becomes of it. */
async function reviewed(pr: Pr) {
  const id = ulid();
  await db().insert(pullRequestReviews).values({
    id, pullRequestId: pr.id, projectId: web.id, headSha: (await row(pr.id)).headSha, trigger: 'auto', status: 'done', runId: ulid(),
    findings: [{ id: 'f1', ...finding(), posted: true, resolvedAt: null }],
  });
  await considerFollowUp(pr.id, id);
  return lastReview(pr);
}
async function teammate(pr: Pr, file: string): Promise<string> {
  const dir = await mkdtemp(join(root, 'mate-'));
  await git(root, 'clone', '-q', '--branch', pr.branch, pr.bare, dir);
  await commit(dir, file, 'theirs\n', 'teammate');
  await git(dir, 'push', '-q', 'origin', pr.branch);
  return git(dir, 'rev-parse', 'HEAD');
}
const refusing = (bare: string) => join(bare, 'hooks', 'pre-receive');
async function refusePushes(bare: string): Promise<void> {
  await writeFile(refusing(bare), '#!/bin/sh\necho "remote: Permission denied to ordi." >&2\nexit 1\n');
  await chmod(refusing(bare), 0o755);
}
const say = async (key: string, taskId: string, text: string) => {
  expect((await as(key).post(`/tasks/${taskId}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } })).status).toBeLessThan(300);
  await drainOutbox();
};
const logOf = async (runId: string) => JSON.stringify(await eventsForRun(runId));
const bind = (...names: Array<'first' | 'second'>) => db().delete(projectRepositories)
  .then(() => db().insert(projectRepositories).values(names.map((n) => ({ projectId: web.id, repositoryId: repos[n].id }))));

beforeAll(async () => {
  await resetDb();
  root = await mkdtemp(join(tmpdir(), 'ordi-follow-up-'));
  env.agentWorkDir = join(root, 'work');
  await mkdir(env.agentWorkDir, { recursive: true });
  users = await seedRolesAndUsers();
  const type = await json(as('owner').post('/project-types', { name: 'Code', revenueSource: 'none' }));
  web = await json(as('owner').post('/projects', { name: 'Web', key: 'WEB', projectTypeId: type.id }));
  for (const name of ['first', 'second'] as const) {
    const bare = join(root, 'acme', `${name}.git`);
    await mkdir(bare, { recursive: true });
    await git(root, 'init', '-q', '--bare', '--initial-branch=main', bare);
    const seed = join(root, `seed-${name}`);
    await git(root, 'clone', '-q', bare, seed);
    await commit(seed, 'README.md', `# ${name}\n`);
    await git(seed, 'push', '-q', 'origin', 'main');
    repos[name] = { id: ulid(), bare, connection: ulid() };
    await db().insert(gitConnections).values({ id: repos[name].connection, provider: 'gitea', instanceUrl: `file://${root}`, credentials: encrypt(JSON.stringify({ token: 'local' })), webhookSecret: 'w', status: 'connected' });
    await db().insert(schema.gitRepositories).values({ id: repos[name].id, connectionId: repos[name].connection, externalId: name, fullName: `acme/${name}`, defaultBranch: 'main' });
  }
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-api03-follow-up-checkout-credential', slot: 'primary' });
  coder = await createAgent(users, { name: 'Coder', maxRunMinutes: 5, concurrency: 5 });
  await addProjectMember(users, web.id, coder.id);
  await addProjectMember(users, web.id, users.member!.userId);
  expect((await as('owner').post(`/projects/${web.id}/secrets`, {
    name: 'PROD_DB', environment: 'staging', availableToAgents: true, audience: [{ type: 'user', id: users.owner!.userId }],
    fields: [{ key: 'url', label: 'URL', type: 'password', value: SECRET }],
  })).status).toBe(201);
  setGitRunner(null);
  restore = setRuntimeAdapter({
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: null }),
    suggestBranchSlug: async () => null,
    run: async (input) => {
      inputs.push(input);
      const base: RuntimeOutcome = {
        status: 'succeeded', sessionId: 'author-session', message: 'Done', error: null, retryAt: null,
        report: { status: 'done', summary: 'Did it.', verification: null, risks: null, prUrl: null, branch: null, question: null },
        usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, costUsd: 0.1, turns: 1, durationMs: 1 },
      };
      return { ...base, ...(await (works.shift() ?? nothing)(input.cwd, input) ?? {}) };
    },
  });
  await drainOutbox();
}, 60_000);

beforeEach(async () => {
  await drainOutbox();
  await db().delete(pullRequestReviews);
  await db().delete(agentRuns);
  await db().delete(gitPullRequests);
  await bind('first');
  works = [];
  inputs = [];
});
afterEach(async () => { for (const r of Object.values(repos)) await rm(refusing(r.bare), { force: true }); });
afterAll(async () => {
  restore?.();
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('a secret an earlier run could not push', () => {
  /** The owner's run commits the value of a secret only the owner opens; the guard refuses the push, and the checkout stays. */
  async function refused(): Promise<Pr> {
    const pr = await opened();
    await say('owner', pr.taskId, 'Connect it to the database, please.');
    works = [(cwd, input) => commit(cwd, 'config.txt', `url=${input.extraEnv!.SECRET_PROD_DB}\n`)];
    const run = await runNext();
    expect(run).toMatchObject({ status: 'failed', trigger: 'comment' });
    expect(run.error).toContain('contains the value of SECRET_PROD_DB');
    expect(await exists(checkoutDir(place(pr)))).toBe(true);
    return pr;
  }

  it('is not published by the run sent to fix a review, which does not know the value', async () => {
    const pr = await refused();
    expect(await reviewed(pr)).toMatchObject({ followUp: 'sent' });
    works = [async (cwd) => {
      expect(await git(cwd, 'log', '--all', '--format=%s')).not.toContain('config.txt');
      await commit(cwd, 'fix.txt', 'fixed\n');
    }];
    const run = await runNext();
    expect(run).toMatchObject({ trigger: 'review', status: 'succeeded' });
    expect(await files(pr)).toEqual(['README.md', 'first.txt', 'fix.txt']);
    expect(await git(pr.bare, 'log', '-p', '--all')).not.toContain(SECRET);
    // The commit is still there for a person, out of the way, and said so without its value.
    const [name] = await kept(pr);
    expect(await git(join(keptDir(place(pr)), name!), 'show', 'HEAD:config.txt')).toContain(SECRET);
    expect(await logOf(run.id)).toContain(`moved to ${join(keptDir(place(pr)), name!)}`);
    expect(await exists(checkoutDir(place(pr)))).toBe(false);
  }, 60_000);

  it('nor by a run for the comment of somebody who may not open it', async () => {
    const pr = await refused();
    await say('member', pr.taskId, 'And a heading?');
    works = [adds('heading.txt')];
    const run = await runNext();
    expect(run).toMatchObject({ trigger: 'comment', requestedBy: users.member!.userId, status: 'succeeded' });
    expect(await files(pr)).toEqual(['README.md', 'first.txt', 'heading.txt']);
    expect(await git(pr.bare, 'log', '-p', '--all')).not.toContain(SECRET);
    expect(await kept(pr)).toHaveLength(1);
  }, 60_000);

  it('the owner\'s Retry finds the commits again after a review was answered, and may push them once the value is out', async () => {
    const pr = await refused();
    const failed = (await db().select().from(agentRuns).where(and(eq(agentRuns.taskId, pr.taskId), eq(agentRuns.status, 'failed'))))[0]!;
    await reviewed(pr);
    works = [nothing];
    await runNext();
    expect(await kept(pr)).toHaveLength(1);
    expect((await as('owner').post(`/agent-runs/${failed.id}/retry`)).status).toBeLessThan(300);
    works = [async (cwd) => {
      await writeFile(join(cwd, 'config.txt'), 'url=$SECRET_PROD_DB\n');
      await git(cwd, 'commit', '-a', '--amend', '-m', 'config from the environment');
    }];
    const run = await runNext();
    expect(run).toMatchObject({ trigger: 'retry', status: 'succeeded' });
    expect(await logOf(run.id)).toContain('Continuing the previous run');
    expect(await files(pr)).toEqual(['README.md', 'config.txt', 'first.txt']);
    expect(await git(pr.bare, 'log', '-p', '--all')).not.toContain(SECRET);
    expect(await kept(pr)).toEqual([]);
  }, 60_000);
});

describe('somebody pushed while the follow-up waited (KD6)', () => {
  it('ordi\'s own does not start, says why on the review and gives its round back', async () => {
    const pr = await opened();
    const r = await reviewed(pr);
    const theirs = await teammate(pr, 'theirs.txt');
    inputs = [];
    // The forge's news of the push has not come: the branch itself tells.
    expect((await row(pr.id)).headSha).toBe(r.headSha);
    const run = await runNext();
    expect(run).toMatchObject({ status: 'cancelled', round: null, startSha: r.headSha, error: 'The review is not of the pull request\'s latest commit' });
    expect(inputs).toEqual([]);
    expect(await db().select().from(schema.apiTokens).where(eq(schema.apiTokens.runId, run.id))).toEqual([]);
    expect(await lastReview(pr)).toMatchObject({ followUp: 'not_sent', followUpReason: 'head_moved', followUpRunId: run.id });
    expect((await roundsUsed([pr.id])).get(pr.id) ?? 0).toBe(0);
    expect(await tip(pr)).toBe(theirs);
    expect(await exists(checkoutDir(place(pr)))).toBe(false);

    // A person sends it there all the same, and it works on top of what is there.
    expect((await as('member').post(`/pull-request-reviews/${r.id}/send-to-author`)).status).toBe(200);
    works = [adds('fix.txt')];
    expect(await runNext()).toMatchObject({ status: 'succeeded', round: null, startSha: null });
    expect(inputs[0]!.prompt).toContain('The branch has newer commits since');
    expect(await files(pr)).toEqual(['README.md', 'first.txt', 'fix.txt', 'theirs.txt']);
    expect(await git(pr.bare, 'merge-base', '--is-ancestor', theirs, pr.branch)).toBe('');
  }, 60_000);

  it('a parked one goes on from its own unfinished push, and stops at somebody else\'s with its round used', async () => {
    const pr = await opened();
    await reviewed(pr);
    works = [async (cwd) => { await commit(cwd, 'half.txt', 'half\n'); return { status: 'rate_limited', error: 'limit', retryAt: Date.now() + 1000 }; }];
    const parked = await runNext();
    expect(parked).toMatchObject({ status: 'waiting_quota', round: 1 });
    expect(await files(pr)).toContain('half.txt');
    const due = () => db().update(agentRuns).set({ nextAttemptAt: new Date(0) }).where(eq(agentRuns.id, parked.id));
    await due();
    works = [async () => ({ status: 'rate_limited', error: 'limit', retryAt: Date.now() + 1000 })];
    expect(await runNext()).toMatchObject({ id: parked.id, status: 'waiting_quota' });
    expect(inputs).toHaveLength(3);
    await teammate(pr, 'theirs.txt');
    await due();
    expect(await runNext()).toMatchObject({ id: parked.id, status: 'cancelled', round: 1 });
    expect(inputs).toHaveLength(3);
    expect(await lastReview(pr)).toMatchObject({ followUp: 'not_sent', followUpReason: 'head_moved' });
  }, 60_000);

  it('a worker that does not say what it found starts none', async () => {
    const pr = await opened();
    await reviewed(pr);
    inputs = [];
    const old: RunBackend = { ...localRunBackend, start: (id, { headSha: _, ...input }) => localRunBackend.start(id, input) };
    const run = await runNext(old);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('The worker is older than the API');
    expect(inputs).toEqual([]);
  }, 60_000);
});

describe('the repository of the pull request', () => {
  it('is where it works and pushes, whichever the project has first', async () => {
    // The one a run without a pull request would not get: which of two that is, the query does not promise.
    await bind('first', 'second');
    const usual = (await resolveRepository(web.id))!.repositoryId === repos.first.id ? 'first' : 'second';
    const its = usual === 'first' ? 'second' : 'first';
    await bind(its);
    const pr = await opened(its);
    await bind('first', 'second');
    expect(await resolveRepository(web.id)).toMatchObject({ repositoryId: repos[usual].id });
    const before = await git(repos[usual].bare, 'for-each-ref');
    await reviewed(pr);
    works = [adds('fix.txt')];
    const run = await runNext();
    expect(run).toMatchObject({ status: 'succeeded' });
    expect(await localRunBackend.repository(run.id)).toMatchObject({ repositoryId: repos[its].id });
    expect(await files(pr)).toContain('fix.txt');
    expect(await git(repos[usual].bare, 'for-each-ref')).toBe(before);
  }, 60_000);

  it('when the project cannot use it, nothing is sent, and a run that waited ends', async () => {
    const pr = await opened();
    await reviewed(pr);
    inputs = [];
    await db().update(gitConnections).set({ status: 'revoked' }).where(eq(gitConnections.id, repos.first.connection));
    try {
      await bind('second', 'first');
      expect(await runNext()).toMatchObject({ status: 'cancelled', round: null });
      expect(inputs).toEqual([]);
      const r = await lastReview(pr);
      expect(r).toMatchObject({ followUp: 'not_sent', followUpReason: 'no_repository' });
      const res = await as('owner').post(`/pull-request-reviews/${r.id}/send-to-author`);
      expect(res.status).toBe(422);
      expect((await json(res)).error.details.code).toBe('no_repository');
    } finally {
      await db().update(gitConnections).set({ status: 'connected' }).where(eq(gitConnections.id, repos.first.connection));
    }
    await bind('second');
    expect(await reviewed(pr)).toMatchObject({ followUp: 'not_sent', followUpReason: 'no_repository' });
  }, 60_000);
});

describe('commits an earlier run could not push', () => {
  /** A comment's run whose push the forge refuses. */
  async function stranded(): Promise<Pr> {
    const pr = await opened();
    await refusePushes(pr.bare);
    await say('member', pr.taskId, 'And a heading?');
    works = [adds('heading.txt')];
    expect((await runNext()).error).toContain('push failed');
    return pr;
  }
  const inPlace = (pr: Pr) => git(checkoutDir(place(pr)), 'log', '-1', '--format=%s');

  it('stay when the follow-up ends early, before or after its checkout, and go out with a Retry', async () => {
    const pr = await stranded();
    const failed = (await db().select().from(agentRuns).where(and(eq(agentRuns.taskId, pr.taskId), eq(agentRuns.status, 'failed'))))[0]!;
    // Merged while it waited.
    await reviewed(pr);
    await db().update(gitPullRequests).set({ state: 'merged' }).where(eq(gitPullRequests.id, pr.id));
    expect(await runNext()).toMatchObject({ status: 'cancelled', round: null });
    expect(await inPlace(pr)).toBe('add heading.txt');
    // Open again, and moved on by somebody: found out only with the checkout made.
    await db().update(gitPullRequests).set({ state: 'open' }).where(eq(gitPullRequests.id, pr.id));
    await reviewed(pr);
    await rm(refusing(pr.bare));
    await teammate(pr, 'theirs.txt');
    expect(await runNext()).toMatchObject({ status: 'cancelled' });
    const [name] = await kept(pr);
    expect(await git(join(keptDir(place(pr)), name!), 'log', '-1', '--format=%s')).toBe('add heading.txt');
    // The pruner leaves them too, however old.
    const guards = { agentDirsPrunable: async (dirs: unknown[]) => dirs.map(() => true), whileHeld: async <T>(_: string, fn: () => Promise<T>) => fn(), holdsUnder: () => false };
    await pruneTaskDirs(new Date(Date.now() + 86_400_000), guards);
    expect(await kept(pr)).toEqual([name]);
    // The branch has moved on without them, so nobody goes on in them by itself.
    expect((await as('member').post(`/agent-runs/${failed.id}/retry`)).status).toBeLessThan(300);
    works = [nothing];
    expect(await runNext()).toMatchObject({ trigger: 'retry', status: 'succeeded' });
    expect(await files(pr)).toEqual(['README.md', 'first.txt', 'theirs.txt']);
    expect(await kept(pr)).toEqual([name]);
    await rm(taskAgentDir(place(pr)), { recursive: true });
  }, 60_000);

  it('a run that ends before it starts leaves them, and the next one pushes them', async () => {
    const pr = await stranded();
    await say('member', pr.taskId, 'Any news?');
    const cancelling: RunBackend = { ...localRunBackend, start: async () => null };
    const run = await runNext(cancelling);
    expect(await inPlace(pr)).toBe('add heading.txt');
    await db().update(agentRuns).set({ status: 'cancelled', finishedAt: new Date() }).where(eq(agentRuns.id, run.id));
    await rm(refusing(pr.bare));
    await say('member', pr.taskId, 'Try again.');
    works = [nothing];
    expect(await runNext()).toMatchObject({ status: 'succeeded' });
    expect(await files(pr)).toEqual(['README.md', 'first.txt', 'heading.txt']);
    expect(await claim('nobody', 1)).toEqual([]);
  }, 60_000);
});
