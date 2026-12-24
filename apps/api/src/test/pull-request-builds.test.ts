/**
 * An agent explains a failed build, or the author fixes it (plan
 * 2026-12-24-001, U4, R32-R35): the forge, git and the model faked
 * (review-helpers.ts), the database, the queue and the API real.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { getDb, schema, eq, and, asc, inArray, sql } from '@ordi/db';
import { docToText, textToDoc, type BuildReport } from '@ordi/shared';
import { env } from '../env';
import { encrypt } from '../lib/crypto';
import { storeGithubAppConfig } from '../lib/runtime-config';
import { setLogStorage } from '../domains/reviews/log-download';
import { setGitRunner, type GitRunner } from '../domains/agents/workspace';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { claimRuns } from '../domains/agents/runs';
import type { RunSubject } from '../domains/agents/run-backend';
import type { RuntimeOutcome } from '../domains/agents/runtime';
import { executeRun } from '../workers/agent-runs';
import { bitbucketPullRequest } from '../domains/integrations/bitbucket';
import { githubPullRequest } from '../domains/integrations/git-webhook';
import { recordFailedChecks, syncPullRequest, type PullRequestDelivery } from '../domains/integrations/pull-requests';
import { BUILD_WAIT_MS, noteFailedBuild, sweepBuilds } from '../domains/reviews/builds';
import * as providers from '../domains/secrets/connections';
import { buildComment, buildDecisionComment } from '../domains/reviews/findings';
import { setForgeRetryDelays, sweepReviews } from '../domains/reviews/service';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, addProjectMember, createAgent, drainOutbox, eventsForRun, type Users } from './agents-helpers';
import { APP, buildReport, FakeForge, FakeReviewer, fakeGit, finding, LOG_HOST, sha, workOff, type FakeCheck } from './review-helpers';

const { pullRequestBuilds, pullRequestReviews, codeReviewSettings, agentRuns, agentProfiles, gitPullRequests, comments, taskAssignees, events, projectSecrets } = schema;
const db = () => getDb().db;

let users: Users;
let web: { id: string };
let shop: { id: string };
let rev: { id: string };
let coder: { id: string };
let workDir: string;
let forge = new FakeForge();
const reviewer = new FakeReviewer();
const repo = { site: ulid(), bb: ulid() };
const githubRepo = { id: repo.site, fullName: 'kdnx/site', provider: 'github' as const, webUrl: 'https://github.com' };
const bitbucketRepo = { id: repo.bb, fullName: 'acme/shop', provider: 'bitbucket' as const, webUrl: 'https://bitbucket.org' };
const as = (key: string) => reqAs(users[key]!.cookie);

// ── Git with one remote, for the author's runs ──

const origin = new Map<string, string>();
const local = new Map<string, string>();
let branch = '';
const git: GitRunner = async (args, opts) => {
  const out = (stdout = '') => ({ stdout, stderr: '' });
  const last = args.at(-1)!;
  switch (args[0]) {
    case 'clone': await mkdir(last, { recursive: true }); local.clear(); return out();
    case 'ls-remote': return out(origin.has(last) ? `${origin.get(last)}\trefs/heads/${last}` : '');
    case 'checkout': branch = last; if (origin.has(last)) local.set(last, origin.get(last)!); return out();
    case 'rev-list': return out('1');
    case 'push': origin.set(last, local.get(last)!); return out();
    case 'rev-parse':
      if (last === 'FETCH_HEAD') return out(origin.get(branch) ?? '');
      if (local.has(last)) return out(local.get(last));
  }
  return fakeGit(args, opts);
};
/** The author's work in one run: a commit, or none, and its report. */
const works = (commit: string | null, meanwhile?: () => Promise<unknown>) => async (): Promise<Partial<RuntimeOutcome>> => {
  if (commit) local.set(branch, sha(commit));
  await meanwhile?.();
  return { status: 'succeeded', sessionId: 'author-session', message: 'Done', report: { status: 'done', summary: 'Did it.', verification: null, risks: null, prUrl: null, branch: null, question: null } };
};

// ── What happens around them ──

const failing = (over: Partial<FakeCheck> = {}): FakeCheck => ({ name: 'test', log: 'expected 700, received 900\n##[error]Process completed with exit code 1.', ...over });

async function deliver(action: PullRequestDelivery['action'], number: number): Promise<string> {
  const synced = await syncPullRequest(githubRepo, githubPullRequest(forge.github(forge.prs.get(number)!), action)!);
  await drainOutbox();
  return synced!.pullRequest.id;
}
/** The checks of the head fail, as the forge tells it: once for each suite. */
async function fails(number: number, checks: FakeCheck[] = [failing()], suites = 1): Promise<void> {
  const { head } = forge.prs.get(number)!;
  forge.checks.set(head, checks);
  for (let i = 0; i < suites; i += 1) await recordFailedChecks(repo.site, head);
  await drainOutbox();
}
/** A person's pull request with failed checks, noted and waiting. */
async function failed(number: number, checks?: FakeCheck[], pr: Parameters<FakeForge['pr']>[1] = {}): Promise<string> {
  forge.pr(number, pr);
  const id = await deliver('opened', number);
  await fails(number, checks);
  return id;
}
/** The wait is over. */
async function later(): Promise<void> {
  await db().update(pullRequestBuilds).set({ dueAt: new Date(Date.now() - 1_000) }).where(eq(pullRequestBuilds.status, 'waiting'));
  await sweepBuilds();
  await drainOutbox();
}
async function settleAll(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    const ran = await workOff();
    await drainOutbox();
    if (!ran) return;
  }
}
/** The one run of its kind that is due, and nothing after it. */
async function runOne(subject: RunSubject): Promise<void> {
  const [run] = await claimRuns('one-run', 1, [subject]);
  await executeRun(localRunBackend, toClaimedRun(run!));
  await drainOutbox();
}

const buildsOf = (pullRequestId: string) => db().select().from(pullRequestBuilds).where(eq(pullRequestBuilds.pullRequestId, pullRequestId)).orderBy(asc(pullRequestBuilds.createdAt));
const buildOf = async (pullRequestId: string) => { const all = await buildsOf(pullRequestId); expect(all).toHaveLength(1); return all[0]!; };
const readers = async () => (await db().select().from(agentRuns).orderBy(asc(agentRuns.createdAt))).filter((r) => r.buildId && r.subject === 'pull_request');
const ciRuns = async () => (await db().select().from(agentRuns).orderBy(asc(agentRuns.createdAt))).filter((r) => r.trigger === 'ci');
const said = async (taskId: string) => (await db().select().from(comments).where(eq(comments.taskId, taskId)).orderBy(asc(comments.createdAt))).map((c) => ({ ...c, text: docToText(c.body) }));
/** Everything written to a forge: tokens aside, nothing may be. */
const written = () => forge.calls.filter((c) => c.method !== 'GET' && !c.path.endsWith('/access_tokens'));

async function newTask(title: string, projectId = web.id): Promise<{ id: string; ref: string }> {
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The confidential budget is 900.' }] }] };
  return json(as('owner').post('/tasks', { projectId, title, description: doc }));
}
const settings = (projectId: string, input: Record<string, unknown>, key = 'owner') => as(key).put(`/projects/${projectId}/code-review`, input);
async function reactIn(projectId: string, extra: Record<string, unknown> = {}): Promise<void> {
  const res = await settings(projectId, { agentUserId: rev.id, ciEnabled: true, monthlyBudgetUsd: 100, maxRunUsd: 2, ...extra });
  if (res.status !== 200) throw new Error(`settings refused: ${await res.text()}`);
}

/** A pull request the author agent opened for a new task. */
async function opened(number: number, title = `Change ${number}`): Promise<{ id: string; task: { id: string; ref: string } }> {
  const task = await newTask(title);
  const { version } = await json(as('owner').get(`/tasks/${task.id}`));
  await as('owner').patch(`/tasks/${task.id}`, { version, assigneeIds: [coder.id] });
  await drainOutbox();
  reviewer.answers.unshift(works(`author-${number}-1`));
  await workOff();
  await drainOutbox();
  forge.pr(number, { title: `${task.ref}: ${title}`, branch, head: origin.get(branch)! });
  return { id: await deliver('opened', number), task };
}
const pushed = (number: number) => { forge.change(number, { head: origin.get(forge.prs.get(number)!.branch)! }); return deliver('updated', number); };

beforeAll(async () => {
  await resetDb();
  workDir = await mkdtemp(join(tmpdir(), 'ordi-builds-'));
  env.agentWorkDir = workDir;
  users = await seedRolesAndUsers();
  await storeGithubAppConfig(APP);
  const type = await json(as('owner').post('/project-types', { name: 'Code', revenueSource: 'none' }));
  web = await json(as('owner').post('/projects', { name: 'Web', key: 'WEB', projectTypeId: type.id }));
  shop = await json(as('owner').post('/projects', { name: 'Shop', key: 'SHO', projectTypeId: type.id, visibility: 'private' }));
  const [gh, bb] = [ulid(), ulid()];
  await db().insert(schema.gitConnections).values([
    { id: gh, provider: 'github', installationId: '90003', accountLogin: 'kdnx', webhookSecret: 'x' },
    { id: bb, provider: 'bitbucket', accountLogin: 'acme', webhookSecret: 'x', credentials: encrypt(JSON.stringify({ type: 'bitbucket', token: 'bb-connection-token' })) },
  ]);
  await db().insert(schema.gitRepositories).values([
    { id: repo.site, connectionId: gh, externalId: '1', fullName: 'kdnx/site' }, { id: repo.bb, connectionId: bb, externalId: '{bb-1}', fullName: 'acme/shop' },
  ]);
  await db().insert(schema.projectRepositories).values([{ projectId: web.id, repositoryId: repo.site }, { projectId: shop.id, repositoryId: repo.site }, { projectId: shop.id, repositoryId: repo.bb }]);
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-api03-build-tests-credential', slot: 'primary' });
  rev = await createAgent(users, { name: 'Rev', maxRunMinutes: 5, concurrency: 5 });
  coder = await createAgent(users, { name: 'Coder', maxRunMinutes: 5, concurrency: 5 });
  for (const a of [rev, coder]) await addProjectMember(users, web.id, a.id);
  await addProjectMember(users, shop.id, rev.id);
  await addProjectMember(users, web.id, users.member!.userId);
  setGitRunner(git);
  setForgeRetryDelays([]);
  setLogStorage((url, init) => fetch(url, init));
  reviewer.install();
  await drainOutbox();
});

beforeEach(async () => {
  await drainOutbox();
  forge = new FakeForge();
  reviewer.reset();
  origin.clear();
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => forge.fetch(input, init));
  await db().delete(pullRequestReviews);
  await db().delete(agentRuns);
  await db().delete(gitPullRequests);
  await db().delete(schema.gitFailedCommits);
  await db().delete(codeReviewSettings);
  await db().update(agentProfiles).set({ enabled: true });
  await reactIn(web.id);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  reviewer.uninstall();
  setGitRunner(null);
  setForgeRetryDelays(null);
  setLogStorage(null);
  await rm(workDir, { recursive: true, force: true });
});

describe('a failed build', () => {
  it('is read once for all checks that fail together, and explained on the task', async () => {
    const task = await newTask('Show the total');
    forge.pr(1, { title: `${task.ref}: Total`, body: 'Adds the total' });
    const id = await deliver('opened', 1);
    const before = Date.now();
    await fails(1, [
      failing({ annotations: [{ path: 'src/total.ts', start_line: 11, annotation_level: 'failure', message: 'Not a number' }, { path: '.github', start_line: 1, annotation_level: 'failure', message: 'Process completed with exit code 1.' }] }),
      failing({ name: 'lint', suite: 2, log: 'src/total.ts: unused variable rows' }),
      failing({ name: 'codecov', suite: 3, app: 'codecov', log: undefined, output: { title: '61% of the diff is covered', summary: 'Two files dropped' } }),
      failing({ name: 'types', suite: 4, conclusion: 'success' }), failing({ name: 'e2e', suite: 5, conclusion: 'pending' }),
    ], 3);
    const noted = await buildOf(id);
    expect(noted).toMatchObject({ status: 'waiting', projectId: web.id, headSha: sha('pr-1'), runId: null });
    expect(noted.dueAt!.getTime()).toBeGreaterThanOrEqual(before + BUILD_WAIT_MS - 1_000);
    // Nothing before its time, and the time is the database's: a restart loses nothing.
    await sweepBuilds();
    expect(await readers()).toHaveLength(0);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'queued', agentUserId: rev.id });
    await settleAll();

    const [run, ...more] = await readers();
    expect(more).toEqual([]);
    expect(run).toMatchObject({ subject: 'pull_request', trigger: 'event', reviewId: null, status: 'succeeded', projectId: web.id });
    const [input] = reviewer.inputs;
    expect(input).toMatchObject({ readOnly: true });
    for (const part of ['3 checks fail', 'expected 700, received 900', 'failure · src/total.ts:11 · Not a number', 'unused variable rows', '61% of the diff is covered', 'R11 +  return rows[0].price;']) expect(input!.prompt).toContain(part);
    // Neither the task, nor what passed, nor what says nothing.
    for (const part of ['confidential', 'Show the total', 'types', 'e2e']) expect(input!.prompt).not.toContain(part);
    expect(input!.prompt).not.toContain('failure · .github');

    const build = await buildOf(id);
    expect(build).toMatchObject({ status: 'done', reason: null, snapshot: null, followUp: null });
    expect((build.checks as Array<{ name: string }>).map((c) => c.name)).toEqual(['test', 'lint', 'codecov']);
    expect((build.report as BuildReport).cause).toBe('The total counts shipping twice.');
    const [comment, ...others] = await said(task.id);
    expect(others).toEqual([]);
    expect(comment).toMatchObject({ authorId: rev.id });
    for (const part of ['#1', sha('pr-1').slice(0, 7), 'test, lint, codecov', 'The total counts shipping twice.', 'comes from the change', 'test · src/total.ts:11 · expected 700, received 900', 'Add shipping once.']) expect(comment!.text).toContain(part);
    // What the agent writes starts nothing.
    const [created] = await db().select().from(events).where(and(eq(events.type, 'comment.created'), eq(events.aggregateId, comment!.id)));
    expect(created!.originRunId).toBe(run!.id);
    expect(written()).toEqual([]);
  });

  it('keeps out of the run log and the record what the log said beyond the report', async () => {
    const id = await failed(2, [failing({ log: 'a line of the log nobody needs\nexpected 700, received 900' })]);
    await later();
    await settleAll();
    const [run] = await readers();
    expect(JSON.stringify(await eventsForRun(run!.id))).not.toContain('nobody needs');
    expect(JSON.stringify(await buildOf(id))).not.toContain('nobody needs');
    expect(await json(as('member').get(`/projects/${web.id}/pull-request-builds`))).toMatchObject({ data: [{ status: 'done', costUsd: 0.25, pullRequest: { number: 2 } }], nextCursor: null });
  });

  it('speaks the task\'s language', async () => {
    const task = await newTask('Показати суму замовлення під списком товарів у кошику');
    await failed(3, undefined, { title: `${task.ref}: Total` });
    await later();
    reviewer.answers = [{ ...buildReport({ cause: 'Доставку додано двічі.', origin: 'flaky' }) } as never];
    await settleAll();
    expect(reviewer.inputs[0]!.prompt).toContain('in Ukrainian.');
    const [comment] = await said(task.id);
    for (const part of ['Імовірна причина: Доставку додано двічі.', 'перевірка нестабільна']) expect(comment!.text).toContain(part);
  });

  it.each([[true], [false], [undefined]])('is never posted to the forge (private: %s)', async (isPrivate) => {
    forge.isPrivate = isPrivate;
    const id = await failed(4);
    await later();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done' });
    expect(written()).toEqual([]);
  });

  it('of a pull request from a fork is read as well, at its own commit', async () => {
    const id = await failed(5, undefined, { fork: true });
    await later();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done' });
    expect(reviewer.inputs[0]!.prompt).toContain('from a fork');
  });

  it('is looked at once per commit, whatever came of it, and again on the next one', async () => {
    const id = await failed(6);
    forge.checks.set(sha('pr-6'), []);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason: 'recovered' });
    await db().update(gitPullRequests).set({ ciFailedSha: null });
    await fails(6);
    await noteFailedBuild(id, web.id);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason: 'recovered' });
    forge.change(6, { head: sha('6b') });
    await deliver('updated', 6);
    await fails(6);
    expect((await buildsOf(id)).map((b) => [b.headSha, b.status])).toEqual([[sha('pr-6'), 'skipped'], [sha('6b'), 'waiting']]);
  });
});

describe('the comments', () => {
  it('load nothing from elsewhere and call nobody, whatever the model or a check put in', () => {
    const picture = '![x](https://evil.example/p.png)';
    const nasty = `${picture}\n\n${picture}\n@everyone <img src=x>`;
    const checks = [{ name: picture }, { name: '\n\n' + picture + '\n\n' }];
    const report: BuildReport = { cause: nasty, fix: nasty, origin: 'change', confidence: 'low', evidence: [{ check: nasty, path: nasty, line: 3, quote: nasty }, { check: null, path: null, line: null, quote: picture }] };
    for (const language of ['en', 'uk'] as const) {
      for (const text of [buildComment({ number: 1, headSha: sha('x'), language, checks, report }), buildDecisionComment({ number: 1, language, rounds: 2, checks })]) {
        const doc = JSON.stringify(textToDoc(text));
        expect(doc).not.toContain('"image"');
        expect(text).not.toMatch(/evil\.example|@everyone|<img/);
      }
    }
    // The same text does make a picture when it is let through.
    expect(JSON.stringify(textToDoc(nasty))).toContain('"image"');
  });
});

describe('when its time comes, a failed build is let go', () => {
  it.each([
    ['head_moved', () => forge.change(10, { head: sha('10b') })],
    ['closed', () => forge.change(10, { state: 'closed' })],
    ['draft', () => forge.change(10, { draft: true })],
    ['recovered', () => forge.checks.set(sha('pr-10'), [failing({ conclusion: 'success' })])],
    ['switched_off', () => settings(web.id, { ciEnabled: false })],
    ['checks_not_readable', () => { forge.checkReads = [403]; }],
    ['forge_refused', () => { forge.reads = [404]; }],
    ['agent_disabled', () => db().update(agentProfiles).set({ enabled: false }).where(eq(agentProfiles.userId, rev.id))],
    ['budget', async () => {
      await settings(web.id, { monthlyBudgetUsd: 2, maxRunUsd: 2 });
      await db().insert(agentRuns).values({ id: ulid(), agentUserId: rev.id, subject: 'pull_request', projectId: web.id, pullRequestId: 'gone', trigger: 'event', status: 'succeeded', runtime: 'claude_code', usage: { costUsd: 0.01 } });
    }],
    ['too_large', () => forge.change(10, { additions: 9_000 })],
  ])('%s', async (reason, happens) => {
    const task = await newTask('Any');
    const id = await failed(10, undefined, { title: `${task.ref}: Any` });
    await happens();
    await later();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason, dueAt: null });
    expect(reviewer.inputs).toHaveLength(0);
    expect(await said(task.id)).toEqual([]);
  });

  it.each([
    ['head_moved', () => forge.change(11, { head: sha('11b') })],
    ['recovered', () => forge.checks.set(sha('pr-11'), [])],
    ['switched_off', () => settings(web.id, { ciEnabled: false })],
  ])('also when the run\'s turn comes: %s', async (reason, happens) => {
    const id = await failed(11);
    await later();
    await happens();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason });
    expect(await readers()).toMatchObject([{ status: 'cancelled' }]);
    expect(reviewer.inputs).toHaveLength(0);
  });

  it('is asked about again while the forge does not answer, and given up after a while', async () => {
    const id = await failed(12);
    forge.reads = [502];
    await later();
    const waiting = await buildOf(id);
    expect(waiting).toMatchObject({ status: 'waiting', attempts: 1 });
    expect(waiting.dueAt!.getTime()).toBeGreaterThan(Date.now());
    forge.checkReads = [500];
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'waiting', attempts: 2 });
    await db().update(pullRequestBuilds).set({ attempts: 7 });
    forge.reads = [502];
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'failed', reason: 'forge_error' });
  });

  it('is taken by one of two sweeps at once', async () => {
    const id = await failed(13);
    await db().update(pullRequestBuilds).set({ dueAt: new Date(0) });
    await Promise.all([sweepBuilds(), sweepBuilds(), sweepBuilds()]);
    expect(await readers()).toHaveLength(1);
    expect(await buildOf(id)).toMatchObject({ status: 'queued', attempts: 1 });
  });
});

describe('who hears of a failed build', () => {
  it('nobody while the reaction is off, also with reviews on', async () => {
    await settings(web.id, { ciEnabled: false, reviewEnabled: true });
    const id = await failed(20);
    expect(await buildsOf(id)).toEqual([]);
  });

  it('a draft of a person is left alone until it is ready', async () => {
    const id = await failed(21, undefined, { draft: true });
    expect(await buildsOf(id)).toEqual([]);
    forge.change(21, { draft: false });
    await deliver('ready_for_review', 21);
    expect(await buildOf(id)).toMatchObject({ status: 'waiting' });
  });

  it('of two projects the task\'s, else the one that switched it on first', async () => {
    await reactIn(shop.id);
    const first = await failed(22);
    expect(await buildOf(first)).toMatchObject({ projectId: web.id });
    const task = await newTask('Private', shop.id);
    const second = await failed(23, undefined, { title: `${task.ref}: Private` });
    expect(await buildOf(second)).toMatchObject({ projectId: shop.id });
    await later();
    await settleAll();
    expect(await said(task.id)).toHaveLength(1);
    // The other project's people see the pull request, and nothing of the report.
    const build = await buildOf(second);
    expect((await as('member').get(`/pull-request-builds/${build.id}`)).status).toBe(404);
    expect((await as('member').get(`/projects/${shop.id}/pull-request-builds`)).status).toBe(404);
    const { data } = await json(as('member').get(`/projects/${web.id}/pull-requests`));
    expect(data.find((p: { number: number }) => p.number === 23).lastBuild).toBeNull();
    expect(data.find((p: { number: number }) => p.number === 22).lastBuild).toMatchObject({ status: 'done', report: { origin: 'change' } });
  });

  it('a private task project that took it is not told apart by whoever may not open it', async () => {
    await db().delete(schema.projectRepositories).where(and(eq(schema.projectRepositories.projectId, web.id), eq(schema.projectRepositories.repositoryId, repo.site)));
    try {
      await reactIn(shop.id);
      const id = await failed(24);
      expect(await buildOf(id)).toMatchObject({ projectId: shop.id });
    } finally {
      await db().insert(schema.projectRepositories).values({ projectId: web.id, repositoryId: repo.site });
    }
  });
});

describe('the logs', () => {
  it('come from the storage host without the forge\'s token', async () => {
    await failed(30);
    await later();
    await settleAll();
    const asked = forge.calls.find((c) => c.path.endsWith('/logs'))!;
    expect(asked).toMatchObject({ host: 'api.github.com', auth: 'Bearer ghs_push_capable_token' });
    const stored = forge.calls.filter((c) => c.host === LOG_HOST);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.auth).toBeNull();
  });

  it('are given without colours, times and secrets, and a huge one by its end and its errors', async () => {
    const created = await as('owner').post(`/projects/${shop.id}/secrets`, {
      environment: 'test', audience: [{ type: 'project' }], name: 'STAGING', fields: [{ key: 'password', label: 'Password', type: 'password', value: 'correct-horse-battery' }],
    });
    expect(created.status, await created.clone().text()).toBe(201);
    for (const [name, value] of [['SHORT', 'hunt3r2'], ['PLAIN', 'admin'], ['PASTED', 'silver-lining-42\n'], ['LINES', 'first-half-1\nother-half\n']]) {
      const res = await as('owner').post(`/projects/${shop.id}/secrets`, {
        environment: 'test', audience: [{ type: 'project' }], name, fields: [{ key: 'password', label: 'Password', type: 'password', value }],
      });
      expect(res.status).toBe(201);
    }
    const time = '2026-12-24T10:00:00.0000000Z ';
    const id = await failed(31, [failing({ log: [
      ...Array.from({ length: 30_000 }, (_, i) => `${time}compiling module number ${i}`), `${time}\u001b[31mError: login with correct-\u001b[0mhorse-battery refused`, `${time}psql admin:hunt3r2@db, not hunt3r2x`, `${time}pasted silver-lining-42 here`, `${time}other-half of it`, `${time}export GITHUB_TOKEN=ghp_${'a1B2'.repeat(9)}`,
      ...Array.from({ length: 3_000 }, (_, i) => `${time}linking module number ${i}`), `${time}the very end`,
    ].join('\n') })]);
    await later();
    const captured: string[] = [];
    reviewer.answers = [async (input) => {
      captured.push(input.prompt, JSON.stringify((await buildOf(id)).snapshot));
      return { structured: buildReport({ cause: `It logs in with ghp_${'a1B2'.repeat(9)}`, evidence: [{ check: 'test', path: null, line: null, quote: `ghp_${'a1B2'.repeat(9)}` }] }) };
    }];
    await settleAll();
    expect(captured).toHaveLength(2);
    for (const text of captured) {
      for (const part of ['Error: login with [redacted] refused', 'psql admin:[redacted]@db, not hunt3r2x', 'the very end', 'lines left out']) expect(text).toContain(part);
      for (const part of ['correct-horse', 'silver-lining', 'other-half', 'ghp_', '\u001b', '[31m', '2026-12-24T10', 'module number 15000']) expect(text).not.toContain(part);
      expect(text.length).toBeLessThan(40_000);
    }
    const build = await buildOf(id);
    expect(build.status).toBe('done');
    expect(JSON.stringify(build.report)).not.toContain('ghp_');
    await db().delete(projectSecrets);
  });

  it('and what a check says of itself hold no value of any project of the repository, wherever it is kept or quoted', async () => {
    // Nothing a pattern would know, in a project other than the one that reads.
    for (const [name, value] of [['PLAIN', 'correct-horse-battery'], ['SPACED', 'blue moon rising']]) {
      const res = await as('owner').post(`/projects/${shop.id}/secrets`, {
        environment: 'test', audience: [{ type: 'project' }], name, fields: [{ key: 'password', label: 'Password', type: 'password', value }],
      });
      expect(res.status).toBe(201);
    }
    const clean = (text: string) => { for (const part of ['correct-horse', 'blue moon', 'blue%20moon', 'blue+moon']) expect(text).not.toContain(part); };
    const checks = () => [
      failing({ name: 'deploy correct-\u001b[31mhorse-battery', output: { title: 'Signed in with blue moon rising' } }),
      failing({ name: 'preview', app: 'ci', url: 'https://ci.example/run?key=blue%20moon%20rising', log: undefined, output: { title: 'correct-horse-battery is wrong' } }),
      failing({ name: 'form', app: 'ci', url: 'https://ci.example/run?ref=blue+moon+rising', log: undefined }),
    ];
    try {
      const task = await newTask('Any');
      const id = await failed(37, checks(), { title: `${task.ref}: Any` });
      await later();
      const queued = await buildOf(id);
      expect(queued.checks).toEqual([{ name: 'deploy [redacted]', url: expect.stringContaining('https://github.com/') }, { name: 'preview', url: null }, { name: 'form', url: null }]);
      let snapshot = '';
      reviewer.answers = [async () => { snapshot = JSON.stringify((await buildOf(id)).snapshot); return { structured: buildReport() }; }];
      await settleAll();
      expect(snapshot).toContain('Signed in with [redacted]');
      for (const text of [snapshot, reviewer.inputs.at(-1)!.prompt, JSON.stringify(await buildOf(id)), ...(await said(task.id)).map((c) => c.text)]) clean(text);
      expect((await said(task.id))[0]!.text).toContain('deploy [redacted], preview, form');

      // The author's brief, also when it has nothing but the names.
      await opened(38);
      await fails(38, checks());
      await later();
      forge.checkReads = [502];
      reviewer.answers = [works(null)];
      await settleAll();
      const { prompt } = reviewer.inputs.at(-1)!;
      expect(prompt).toContain('# Failed build of your pull request');
      expect(prompt).toContain('deploy [redacted]');
      clean(prompt);
    } finally {
      await db().delete(projectSecrets);
    }
  });

  it('with a line too long for the detector give away nothing at its start', async () => {
    const [word, long] = ['Sup3rS3cretW0rd', 'aZ09'.repeat(1_500)];
    await failed(39, [failing({ log: [
      `Error: password=${word} ${'x '.repeat(3_000)}`, `Error: Authorization: Bearer ${'q7Rt'.repeat(10)} ${'y'.repeat(6_000)}`, `Error: Authorization: Bearer ${long}`, 'expected 700, received 900',
    ].join('\n') })]);
    await later();
    await settleAll();
    const { prompt } = reviewer.inputs[0]!;
    for (const part of ['Error: password=[redacted]', 'expected 700, received 900', 'the rest of the line left out']) expect(prompt).toContain(part);
    for (const part of [word, 'q7Rtq7Rt', 'aZ09aZ09', 'yyyy']) expect(prompt).not.toContain(part);
  });

  it('are not used while a secrets provider cannot say what to take out', async () => {
    const spy = vi.spyOn(providers, 'linkedConnections').mockRejectedValue(new Error('no answer'));
    const secretId = ulid();
    await db().insert(projectSecrets).values({ id: secretId, projectId: web.id, name: 'FROM_PROVIDER', environment: 'test', source: 'provider', fields: [{ key: 'k', label: 'K', type: 'password', hasValue: true, ref: 'K' }], createdBy: users.owner!.userId });
    try {
      const id = await failed(32);
      await later();
      // Not even a name is stored, and the provider is asked again.
      expect(await buildOf(id)).toMatchObject({ status: 'waiting', checks: [] });
      for (let i = 0; i < 7; i += 1) await later();
      expect(await buildOf(id)).toMatchObject({ status: 'failed', reason: 'secrets_unavailable', checks: [] });
      // It stops answering between the decision and the run.
      spy.mockResolvedValueOnce(new Map());
      const next = await failed(36);
      await later();
      expect(await buildOf(next)).toMatchObject({ status: 'queued' });
      await settleAll();
      expect(await buildOf(next)).toMatchObject({ status: 'failed', reason: 'secrets_unavailable' });
      expect(reviewer.inputs).toHaveLength(0);
    } finally {
      spy.mockRestore();
      await db().delete(projectSecrets).where(eq(projectSecrets.id, secretId));
    }
  });

  it.each([
    ['no permission and nothing else said', [failing({ log: 403 })], 'logs_not_readable'],
    ['no permission and only an exit code', [failing({ log: 403, annotations: [{ path: '.github', start_line: 1, annotation_level: 'failure', message: 'Process completed with exit code 1.' }] })], 'logs_not_readable'],
    ['an outside check with nothing but a name', [failing({ app: 'ci', log: undefined })], 'nothing_to_read'],
    ['a log that expired', [failing({ log: 410 })], 'nothing_to_read'],
  ])('%s: the record says why', async (_name, checks, reason) => {
    const id = await failed(33, checks);
    await later();
    await settleAll();
    const build = await buildOf(id);
    expect(build).toMatchObject({ status: 'skipped', reason });
    expect(build.checks).toHaveLength(1);
    expect(reviewer.inputs).toHaveLength(0);
  });

  it('are done without when the annotations say enough', async () => {
    const id = await failed(34, [failing({ log: 403, annotations: [{ path: 'src/total.ts', start_line: 3, annotation_level: 'failure', message: 'Cannot find name rows' }] })]);
    await later();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done' });
    expect(reviewer.inputs[0]!.prompt).toContain('Cannot find name rows');
    expect(reviewer.inputs[0]!.prompt).toContain('may not read the logs');
  });

  it('of a handful of checks are read, and the others named', async () => {
    await failed(35, Array.from({ length: 8 }, (_, i) => failing({ name: `job-${i}`, log: `${'filler\n'.repeat(9_000)}error in job ${i}` })));
    await later();
    await settleAll();
    expect(forge.calls.filter((c) => c.host === LOG_HOST)).toHaveLength(5);
    const { prompt } = reviewer.inputs[0]!;
    expect(prompt).toContain('error in job 4');
    expect(prompt).toContain('job-7');
    expect(prompt).not.toContain('error in job 5');
    expect(prompt.length).toBeLessThan(60_000);
  });
});

describe('the run', () => {
  it('counts in the month, and is no review', async () => {
    await reactIn(web.id, { monthlyBudgetUsd: 5, maxRunUsd: 2 });
    await failed(40);
    await later();
    expect(await json(as('member').get(`/projects/${web.id}/code-review`))).toMatchObject({ ciEnabled: true, reviewEnabled: false, month: { spentUsd: 0, reservedUsd: 2 } });
    await settleAll();
    expect(await json(as('member').get(`/projects/${web.id}/code-review`))).toMatchObject({ month: { spentUsd: 0.25, reservedUsd: 0 } });
    expect(await db().select().from(pullRequestReviews)).toEqual([]);
  });

  it.each([
    ['bad_output', { structured: { nothing: true } }], ['run_budget', { status: 'failed', failure: 'max_budget', error: 'over' }], ['run_failed', { status: 'failed', error: 'crashed' }],
  ] as const)('that gives no answer leaves the reason: %s', async (reason, outcome) => {
    const task = await newTask('Any');
    const id = await failed(41, undefined, { title: `${task.ref}: Any` });
    await later();
    reviewer.answers = [outcome as never];
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'failed', reason, snapshot: null });
    expect(await said(task.id)).toEqual([]);
  });

  it('of an agent switched off meanwhile is let go by the sweep', async () => {
    const id = await failed(42);
    await later();
    await db().update(agentProfiles).set({ enabled: false }).where(eq(agentProfiles.userId, rev.id));
    await sweepBuilds();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason: 'agent_disabled' });
    expect(await readers()).toMatchObject([{ status: 'cancelled' }]);
  });

  it('that ended while the API was going down is settled by the sweep, with one comment', async () => {
    const task = await newTask('Any');
    const id = await failed(43, undefined, { title: `${task.ref}: Any` });
    await later();
    const { runId } = await buildOf(id);
    await db().update(pullRequestBuilds).set({ status: 'running', report: buildReport() });
    await db().update(agentRuns).set({ status: 'succeeded' }).where(eq(agentRuns.id, runId!));
    await Promise.all([sweepBuilds(), sweepBuilds()]);
    await sweepBuilds();
    expect(await buildOf(id)).toMatchObject({ status: 'done' });
    const comments = await said(task.id);
    expect(comments).toHaveLength(1);
    // Nobody's run is going here, and the comment is still that run's doing: it starts no automation.
    const [created] = await db().select().from(events).where(and(eq(events.type, 'comment.created'), eq(events.aggregateId, comments[0]!.id)));
    expect(created!.originRunId).toBe(runId);
  });

  describe('and its comment', () => {
    async function read(number: number): Promise<{ id: string; task: { id: string } }> {
      const task = await newTask('Any');
      const id = await failed(number, undefined, { title: `${task.ref}: Any` });
      await later();
      return { id, task };
    }
    /** The database takes no comment, or takes it and then not the end of the build. */
    const breaking = async (at: 'comment' | 'end', fn: () => Promise<void>) => {
      const [table, when] = at === 'comment' ? [sql`comments`, sql`before insert on comments for each row`] : [sql`pull_request_builds`, sql`before update on pull_request_builds for each row when (new.status = 'done')`];
      await db().execute(sql`create function out_of_space() returns trigger language plpgsql as $$ begin raise exception 'out of space'; end $$`);
      await db().execute(sql`create trigger out_of_space ${when} execute function out_of_space()`);
      try { await fn(); } finally { await db().execute(sql`drop trigger out_of_space on ${table}`); await db().execute(sql`drop function out_of_space()`); }
    };

    it.each(['comment', 'end'] as const)('are saved together: when the %s fails there is neither, and the next sweep leaves both', async (at) => {
      const { id, task } = await read(45);
      await breaking(at, async () => {
        await settleAll();
        expect(await buildOf(id)).toMatchObject({ status: 'running', taskCommentedAt: null, report: { cause: expect.any(String) } });
        expect(await said(task.id)).toEqual([]);
      });
      await Promise.all([sweepBuilds(), sweepBuilds()]);
      const build = await buildOf(id);
      expect(build).toMatchObject({ status: 'done', reason: null });
      expect(build.taskCommentedAt).toBeTruthy();
      expect(await said(task.id)).toHaveLength(1);
    });

    it('do not keep each other for ever', async () => {
      const { id, task } = await read(46);
      await breaking('comment', async () => {
        await settleAll();
        for (let i = 0; i < 8; i += 1) await sweepBuilds();
      });
      expect(await buildOf(id)).toMatchObject({ status: 'done', reason: 'task_not_told', taskCommentedAt: null });
      expect(await said(task.id)).toEqual([]);
    });

    it('a refusal is recorded, and the report is there to read', async () => {
      const { id, task } = await read(47);
      reviewer.answers = [async () => {
        await db().update(schema.projectMembers).set({ role: 'viewer' }).where(and(eq(schema.projectMembers.projectId, web.id), eq(schema.projectMembers.userId, rev.id)));
        return { structured: buildReport() };
      }];
      try {
        await settleAll();
      } finally {
        await db().update(schema.projectMembers).set({ role: 'member' }).where(and(eq(schema.projectMembers.projectId, web.id), eq(schema.projectMembers.userId, rev.id)));
      }
      const build = await buildOf(id);
      expect(build).toMatchObject({ status: 'done', reason: 'task_not_told', taskCommentedAt: null });
      expect(await json(as('member').get(`/pull-request-builds/${build.id}`))).toMatchObject({ status: 'done', reason: 'task_not_told', report: { cause: expect.any(String) } });
      expect(await said(task.id)).toEqual([]);
    });
  });

  it('is not retried by hand: a commit is looked at once', async () => {
    await failed(44);
    await later();
    reviewer.answers = [{ status: 'failed', error: 'crashed' }];
    await settleAll();
    const [run] = await readers();
    const res = await as('owner').post(`/agent-runs/${run!.id}/retry`);
    expect(res.status).toBe(422);
    expect((await json(res)).error.details.code).toBe('build_once');
    expect(await db().select().from(pullRequestReviews)).toEqual([]);
  });
});

describe('the author, an ordi agent', () => {
  it('gets the failure instead, with a round, and nobody else reads it', async () => {
    const { id, task } = await opened(50, 'Show the total');
    await fails(50, [failing({ log: 'expected 700, received 900\nexport API_TOKEN=ghp_' + 'a1B2'.repeat(9) })]);
    await later();
    const build = await buildOf(id);
    const [run] = await ciRuns();
    expect(run).toMatchObject({ agentUserId: coder.id, taskId: task.id, round: 1, buildId: build.id, reviewId: null, requestedBy: null, startSha: sha('author-50-1'), sessionId: 'author-session', status: 'queued' });
    expect(build).toMatchObject({ status: 'sent', followUp: 'sent', followUpRunId: run!.id, agentUserId: null, runId: null });
    reviewer.answers = [works('author-50-2')];
    await settleAll();

    expect(await readers()).toEqual([]);
    const input = reviewer.inputs.at(-1)!;
    expect(input).toMatchObject({ resume: 'author-session' });
    for (const part of ['# Failed build of your pull request', 'round 1 of 2', 'expected 700, received 900', 'source="build_log" role="context"', 'Never make a check pass by switching it off', 'change nothing and say so on the task']) expect(input.prompt).toContain(part);
    expect(input.prompt).not.toContain('ghp_');
    expect(origin.get(forge.prs.get(50)!.branch)).toBe(sha('author-50-2'));

    const detail = await json(as('member').get(`/pull-request-builds/${build.id}`));
    expect(detail).toMatchObject({ status: 'sent', report: null, costUsd: 0, followUp: { status: 'sent', round: 1, maxRounds: 2, run: { id: run!.id, status: 'succeeded', agent: { name: 'Coder' } } }, pullRequest: { authorAgent: { roundsUsed: 1 } } });
    // Not twice, by Retry either.
    const retry = await as('owner').post(`/agent-runs/${run!.id}/retry`);
    expect((await json(retry)).error.details.code).toBe('build_once');
  });

  it('gets it for its draft as well', async () => {
    const { id } = await opened(51);
    forge.change(51, { draft: true });
    await deliver('converted_to_draft', 51);
    await fails(51);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'sent' });
  });

  it('shares its two rounds with reviews; then the project\'s agent explains, and a person is asked once', async () => {
    await settings(web.id, { reviewEnabled: true });
    const { id, task } = await opened(52);
    // Round 1: the review.
    reviewer.answers = [{ findings: [finding()] }, works('author-52-2')];
    await settleAll();
    await pushed(52);
    // Round 2: the build. The review of the same commit finds something too, and comes first or waits.
    reviewer.answers = [{ findings: [] }];
    await workOff();
    await drainOutbox();
    await fails(52);
    await later();
    reviewer.answers = [works('author-52-3')];
    await settleAll();
    await pushed(52);
    expect((await db().select().from(agentRuns).where(inArray(agentRuns.trigger, ['review', 'ci'])).orderBy(asc(agentRuns.createdAt))).map((r) => [r.trigger, r.round])).toEqual([['review', 1], ['ci', 2]]);

    // Both are used.
    reviewer.answers = [{ findings: [] }];
    await workOff();
    await drainOutbox();
    await fails(52);
    await later();
    await settleAll();
    const last = (await buildsOf(id)).at(-1)!;
    expect(last).toMatchObject({ status: 'done', followUp: 'needs_person', agentUserId: rev.id });
    const all = await said(task.id);
    const asked = all.filter((c) => c.text.includes('a person has to decide'));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ authorId: coder.id });
    expect(asked[0]!.text).toContain('its build fails again');
    expect(all.filter((c) => c.authorId === rev.id && c.text.includes('Likely cause'))).toHaveLength(1);
    const created = await db().select().from(events).where(and(eq(events.type, 'comment.created'), eq(events.aggregateId, asked[0]!.id)));
    expect(created[0]!.originRunId).toBeTruthy();

    // The next failure does not ask again.
    forge.change(52, { head: sha('52-by-hand') });
    await deliver('updated', 52);
    await fails(52);
    await later();
    await settleAll();
    expect((await said(task.id)).filter((c) => c.text.includes('a person has to decide'))).toHaveLength(1);
    expect(await ciRuns()).toHaveLength(1);
  });

  it('is waited for while it works: a new commit ends the matter', async () => {
    const { id, task } = await opened(53);
    const running = await as('owner').post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Make it blue' }] }] } });
    expect(running.status).toBe(201);
    await drainOutbox();
    await fails(53);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'waiting', followUp: 'waiting', dueAt: null });
    await sweepBuilds();
    expect(await buildOf(id)).toMatchObject({ status: 'waiting', followUp: 'waiting', dueAt: null });
    reviewer.answers = [works('author-53-2', async () => { forge.change(53, { head: sha('author-53-2') }); })];
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason: 'head_moved', followUp: null });
    expect(await ciRuns()).toEqual([]);
  });

  it('is waited for while it works: without a new commit the failure follows', async () => {
    const { id, task } = await opened(54);
    await as('owner').post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Why like this?' }] }] } });
    await drainOutbox();
    await fails(54);
    await later();
    reviewer.answers = [works(null)];
    await runOne('task');
    expect(await buildOf(id)).toMatchObject({ status: 'sent' });
    expect(await ciRuns()).toMatchObject([{ round: 1, status: 'queued' }]);
  });

  it.each([
    ['is switched off', async () => { await db().update(agentProfiles).set({ enabled: false }).where(eq(agentProfiles.userId, coder.id)); }, 'agent_disabled'],
    ['had its task deleted', async (taskId: string) => { await db().update(schema.tasks).set({ deletedAt: new Date() }).where(eq(schema.tasks.id, taskId)); }, 'task_gone'],
  ])('is not waited for when it %s and no worker takes its run', async (_name, happens, reason) => {
    const { id, task } = await opened(64);
    await as('owner').post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Why like this?' }] }] } });
    await drainOutbox();
    await fails(64);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'waiting', followUp: 'waiting', dueAt: null });
    await happens(task.id);
    await sweepBuilds();
    expect(await buildOf(id)).toMatchObject({ status: 'queued', agentUserId: rev.id, followUp: 'not_sent', followUpReason: reason });
    expect(await ciRuns()).toEqual([]);
  });

  it.each([
    ['when its turn comes', async () => { await settleAll(); }],
    ['by the sweep, with no worker about', async () => { await sweepReviews(); }],
  ])('does not start once the project wants no failed builds looked at: %s', async (_name, turn) => {
    const { id } = await opened(65);
    await fails(65);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'sent' });
    await settings(web.id, { ciEnabled: false });
    const before = reviewer.inputs.length;
    await turn();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason: 'switched_off', followUp: null, followUpRunId: null });
    expect(await ciRuns()).toMatchObject([{ status: 'cancelled', round: null }]);
    expect(reviewer.inputs).toHaveLength(before);
  });

  it('does not start on a commit somebody else pushed: the project\'s agent explains it', async () => {
    const { id, task } = await opened(55);
    forge.change(55, { head: sha('55-by-a-person') });
    await deliver('updated', 55);
    await fails(55);
    await later();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done', followUp: 'not_sent', followUpReason: 'head_not_by_author' });
    expect(await ciRuns()).toEqual([]);
    expect((await said(task.id)).filter((c) => c.authorId === rev.id)).toHaveLength(1);
  });

  it('that may not start any more leaves it to the project\'s agent, and gives the round back', async () => {
    const { id, task } = await opened(56);
    await fails(56);
    await later();
    await db().delete(taskAssignees).where(eq(taskAssignees.taskId, task.id));
    await settleAll();
    expect(await ciRuns()).toMatchObject([{ status: 'cancelled', round: null }]);
    expect(await buildOf(id)).toMatchObject({ status: 'waiting', followUp: 'not_sent', followUpReason: 'task_reassigned' });
    await sweepBuilds();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done', followUp: 'not_sent', agentUserId: rev.id });
    expect(await ciRuns()).toHaveLength(1);
  });

  it('whose run breaks off before it starts leaves it to the project\'s agent; a person who cancels it means it', async () => {
    const { id } = await opened(61);
    await fails(61);
    await later();
    const [run] = await claimRuns('one-run', 1, ['task']);
    await localRunBackend.fail(run!.id, 'clone failed');
    expect(await buildOf(id)).toMatchObject({ status: 'waiting', followUp: 'not_sent', followUpReason: 'not_started' });
    await sweepBuilds();
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done', followUp: 'not_sent' });
    expect(await ciRuns()).toMatchObject([{ status: 'failed', round: null }]);

    const other = await opened(62);
    await fails(62);
    await later();
    const { followUpRunId } = await buildOf(other.id);
    expect((await as('owner').post(`/agent-runs/${followUpRunId}/cancel`)).status).toBe(200);
    await later();
    expect(await buildOf(other.id)).toMatchObject({ status: 'sent', followUp: 'sent' });
    expect((await ciRuns()).at(-1)).toMatchObject({ status: 'cancelled', round: 1 });
  });

  it('switched off while its run waits: the sweep leaves it to the project\'s agent', async () => {
    const { id } = await opened(63);
    await fails(63);
    await later();
    await db().update(agentProfiles).set({ enabled: false }).where(eq(agentProfiles.userId, coder.id));
    await sweepReviews();
    await sweepBuilds();
    expect(await buildOf(id)).toMatchObject({ status: 'queued', followUp: 'not_sent', followUpReason: 'agent_disabled', agentUserId: rev.id });
    expect(await ciRuns()).toMatchObject([{ status: 'cancelled', round: null }]);
  });

  it.each([
    ['recovered', () => forge.checks.set(sha('author-57-1'), [])],
    ['head_moved', async () => { origin.set(forge.prs.get(57)!.branch, sha('57-by-a-person')); }],
  ])('has nothing left to do when its turn comes: %s', async (reason, happens) => {
    const { id } = await opened(57);
    await fails(57);
    await later();
    await happens();
    const before = reviewer.inputs.length;
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason, followUp: null });
    expect(await ciRuns()).toMatchObject([{ status: 'cancelled', round: null }]);
    expect(reviewer.inputs).toHaveLength(before);
    expect(await readers()).toEqual([]);
  });

  it('starts from the names of the checks when their logs cannot be had', async () => {
    const { id } = await opened(58);
    await fails(58, [failing({ log: 403 })]);
    await later();
    reviewer.answers = [works(null)];
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'sent' });
    expect(reviewer.inputs.at(-1)!.prompt).toContain('may not read the logs');
    const other = await opened(59);
    await fails(59);
    await later();
    forge.checkReads = [502];
    reviewer.answers = [works(null)];
    await settleAll();
    expect(await buildOf(other.id)).toMatchObject({ status: 'sent' });
    expect(reviewer.inputs.at(-1)!.prompt).toContain('the forge did not give it');
  });

  it('gets it also when the project\'s agent has no money or no license to read', async () => {
    await db().update(agentProfiles).set({ enabled: false }).where(eq(agentProfiles.userId, rev.id));
    const { id } = await opened(60);
    forge.change(60, { additions: 9_000 });
    await fails(60);
    await later();
    expect(await buildOf(id)).toMatchObject({ status: 'sent' });
  });
});

describe('on Bitbucket', () => {
  const head = sha('pr-70');
  async function failedThere(statuses: Parameters<FakeForge['statuses']['set']>[1], pr = {}): Promise<string> {
    await reactIn(shop.id);
    forge.pr(70, pr);
    const synced = await syncPullRequest(bitbucketRepo, bitbucketPullRequest('pullrequest:created', { pullrequest: forge.bitbucket(forge.prs.get(70)!), repository: { is_private: true } })!);
    forge.statuses.set(head, statuses);
    await recordFailedChecks(repo.bb, head);
    await drainOutbox();
    await later();
    return synced!.pullRequest.id;
  }

  it('the failed steps of a pipeline are read, found by the whole commit', async () => {
    const id = await failedThere([
      { name: 'Pipeline for change-70', steps: [{ name: 'Install', result: 'SUCCESSFUL', log: 'fine' }, { name: 'Test', log: 'expected 700, received 900' }] },
      { name: 'Deploy preview', state: 'SUCCESSFUL' },
    ]);
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done', headSha: head.slice(0, 12), checks: [{ name: 'Pipeline for change-70' }] });
    const { prompt } = reviewer.inputs[0]!;
    expect(prompt).toContain('[step: Test]\nexpected 700, received 900');
    expect(prompt).not.toContain('Install');
    expect(forge.calls.filter((c) => c.host === LOG_HOST).map((c) => c.auth)).toEqual([null]);
    expect(written()).toEqual([]);
  });

  it('of another build system there is what its status says', async () => {
    const id = await failedThere([{ name: 'Jenkins', description: 'Build #12: 3 tests failed', url: 'https://jenkins.example/12' }]);
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'done' });
    for (const part of ['Jenkins', 'https://jenkins.example/12', 'Build #12: 3 tests failed', 'runs outside the forge']) expect(reviewer.inputs[0]!.prompt).toContain(part);
    expect(forge.calls.some((c) => c.path.includes('/pipelines'))).toBe(false);
  });

  it('a token that may not read pipelines, and a fork, are said so', async () => {
    forge.pipelineReads = [403];
    const id = await failedThere([{ name: 'Pipeline', steps: [{ name: 'Test', log: 'x' }] }]);
    await settleAll();
    expect(await buildOf(id)).toMatchObject({ status: 'skipped', reason: 'logs_not_readable' });
    await db().delete(gitPullRequests);
    await db().delete(schema.gitFailedCommits);
    expect(await buildOf(await failedThere([{ name: 'Jenkins', description: 'failed' }], { fork: true }))).toMatchObject({ status: 'skipped', reason: 'fork_unsupported' });
  });
});

describe('the setting', () => {
  it('is off by default, apart from reviews, and needs an agent and the right to give it work', async () => {
    await db().delete(codeReviewSettings);
    expect(await json(as('owner').get(`/projects/${web.id}/code-review`))).toMatchObject({ ciEnabled: false, reviewEnabled: false });
    expect((await settings(web.id, { ciEnabled: true })).status).toBe(400);
    expect((await settings(web.id, { ciEnabled: true, agentUserId: rev.id }, 'member')).status).toBe(403);
    expect(await json(settings(web.id, { ciEnabled: true, agentUserId: rev.id }))).toMatchObject({ ciEnabled: true, reviewEnabled: false });
    expect((await settings(web.id, { agentUserId: null })).status).toBe(400);
    // A project admin without the right to assign this agent cannot switch it on, and can switch it off.
    await db().update(agentProfiles).set({ assignPolicy: 'agents_managers' }).where(eq(agentProfiles.userId, rev.id));
    await db().update(schema.projectMembers).set({ role: 'admin' }).where(and(eq(schema.projectMembers.projectId, web.id), eq(schema.projectMembers.userId, users.member!.userId)));
    try {
      expect((await settings(web.id, { ciEnabled: false }, 'member')).status).toBe(200);
      expect((await settings(web.id, { ciEnabled: true }, 'member')).status).toBe(403);
      // With both on, one goes off while the other stays.
      expect((await settings(web.id, { ciEnabled: true, reviewEnabled: true })).status).toBe(200);
      expect(await json(settings(web.id, { ciEnabled: false }, 'member'))).toMatchObject({ ciEnabled: false, reviewEnabled: true });
      expect((await settings(web.id, { reviewEnabled: false, maxChangedLines: 9_000 }, 'member')).status).toBe(200);
      expect((await settings(web.id, { reviewEnabled: true }, 'member')).status).toBe(403);
    } finally {
      await db().update(agentProfiles).set({ assignPolicy: 'project_members' }).where(eq(agentProfiles.userId, rev.id));
      await db().update(schema.projectMembers).set({ role: 'member' }).where(and(eq(schema.projectMembers.projectId, web.id), eq(schema.projectMembers.userId, users.member!.userId)));
    }
  });

  it('lists builds page by page, for one pull request as well', async () => {
    const first = await failed(80);
    await failed(81);
    await failed(82);
    const page = await json(as('member').get(`/projects/${web.id}/pull-request-builds?limit=2`));
    expect(page.data.map((b: { pullRequest: { number: number } }) => b.pullRequest.number)).toEqual([82, 81]);
    const rest = await json(as('member').get(`/projects/${web.id}/pull-request-builds?limit=2&cursor=${page.nextCursor}`));
    expect(rest).toMatchObject({ data: [{ pullRequest: { number: 80 }, status: 'waiting', dueAt: expect.any(String), checks: [], report: null, followUp: null }], nextCursor: null });
    expect((await json(as('member').get(`/projects/${web.id}/pull-request-builds?pullRequestId=${first}`))).data).toHaveLength(1);
    // One that waited for long comes first once it has ended.
    await db().update(pullRequestBuilds).set({ finishedAt: new Date(Date.now() + 60_000) }).where(eq(pullRequestBuilds.pullRequestId, first));
    const [newest] = (await json(as('member').get(`/projects/${web.id}/pull-request-builds?limit=1`))).data;
    expect(newest.pullRequestId).toBe(first);
    });
});
