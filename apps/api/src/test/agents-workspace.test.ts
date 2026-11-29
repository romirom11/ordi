/**
 * Run workspaces against real git (plan 2026-09-05-001, R26, R28): clone
 * from a bare repository over file://, the task branch, what gets staged
 * (tracked edits and new sources, never node_modules, .env, build output),
 * the push, and a second run continuing the same branch.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDb, schema, eq } from '@ordi/db';
import { resetDb, seedRolesAndUsers } from './helpers';
import { setupWorkspace, type Workspace } from './agents-helpers';
import {
  prepareWorkspace, publishWorkspace, cleanupWorkspace, setGitRunner, checkoutDir, redactGitError, explainPushError,
  pullRequestTitle, buildPullRequestBody, readPullRequestTemplate,
} from '../domains/agents/workspace';
import { buildTaskBrief, buildRulesOfEngagement } from '../domains/agents/prompt';
import { PASTED_SECRET_MARKER } from '../domains/agents/pasted-secrets';
import { resolveRepository } from '../domains/agents/repository';
import { encrypt } from '../lib/crypto';
import { env } from '../env';

const execFileAsync = promisify(execFile);

let ws: Workspace;
let root: string;
let bare: string;

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, env: { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  return stdout;
}

beforeAll(async () => {
  await resetDb();
  root = await mkdtemp(join(tmpdir(), 'ordi-ws-'));
  env.agentWorkDir = join(root, 'work');
  await mkdir(env.agentWorkDir, { recursive: true });
  // origin: bare repo with one commit on main, at file://<root>/acme/real.git
  bare = join(root, 'acme', 'real.git');
  await mkdir(bare, { recursive: true });
  await git(['init', '--bare', '--initial-branch=main', bare], root);
  const seed = join(root, 'seed');
  await git(['clone', bare, seed], root);
  await writeFile(join(seed, 'README.md'), '# real\n');
  await writeFile(join(seed, '.gitignore'), 'ignored.txt\n');
  await git(['add', '-A'], seed);
  await git(['commit', '-m', 'init'], seed);
  await git(['push', 'origin', 'main'], seed);

  const users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'WSG');
  const { db } = getDb();
  const connId = '01JWSGCONN000000000000000A';
  await db.insert(schema.gitConnections).values({
    id: connId, provider: 'gitea', instanceUrl: `file://${root}`, credentials: encrypt(JSON.stringify({ token: 'local' })), webhookSecret: 'w', status: 'connected',
  });
  const repoId = '01JWSGREPO000000000000000A';
  await db.insert(schema.gitRepositories).values({ id: repoId, connectionId: connId, externalId: '1', fullName: 'acme/real', defaultBranch: 'main' });
  await db.insert(schema.projectRepositories).values({ projectId: ws.projectId, repositoryId: repoId });
  setGitRunner(null);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('workspace with real git', () => {
  it('clones, stages only real work, pushes the task branch, and a later run continues it', async () => {
    const input = { taskId: ws.taskId, projectId: ws.projectId, projectKey: 'WSG', taskNumber: 1, taskTitle: 'Real git', agentName: 'Claude', agentEmail: 'claude@test.local', repo: await resolveRepository(ws.projectId) };
    const w = await prepareWorkspace(input);
    expect(w.repo?.fullName).toBe('acme/real');
    const branch = w.branch!;
    expect(branch).toMatch(/wsg-1-real-git$/);
    expect(w.dir).toBe(checkoutDir(ws.taskId));
    expect((await git(['rev-parse', '--abbrev-ref', 'HEAD'], w.dir)).trim()).toBe(branch);

    // The agent's work: a tracked edit, a new source file, and junk of every kind.
    await writeFile(join(w.dir, 'README.md'), '# real\n\nchanged\n');
    await mkdir(join(w.dir, 'src'), { recursive: true });
    await writeFile(join(w.dir, 'src', 'new.ts'), 'export const x = 1;\n');
    await mkdir(join(w.dir, 'node_modules', 'left'), { recursive: true });
    await writeFile(join(w.dir, 'node_modules', 'left', 'index.js'), '');
    await mkdir(join(w.dir, 'dist'), { recursive: true });
    await writeFile(join(w.dir, 'dist', 'out.js'), '');
    await writeFile(join(w.dir, '.env'), 'SECRET=1\n');
    await writeFile(join(w.dir, '.env.local'), 'SECRET=2\n');
    await writeFile(join(w.dir, 'build.log'), 'noise\n');
    await writeFile(join(w.dir, 'ignored.txt'), 'gitignored\n');

    const published = await publishWorkspace(w, { ref: 'WSG-1', title: 'Real git', summary: 'did it', existingPrUrl: null });
    expect(published).toMatchObject({ pushed: true, commits: 1, prUrl: null }); // no PR API for a non-GitHub provider

    const files = (await git(['ls-tree', '-r', '--name-only', branch], bare)).trim().split('\n').sort();
    expect(files).toEqual(['.gitignore', 'README.md', 'src/new.ts']);
    expect(await git(['log', '-1', '--format=%s', branch], bare)).toContain('WSG-1: Real git');
    expect(await git(['log', '-1', '--format=%an <%ae>', branch], bare)).toContain('Claude <claude@test.local>');
    await cleanupWorkspace(ws.taskId);

    // A follow-up run finds the branch on origin and continues on it.
    const again = await prepareWorkspace({ ...input, existingBranch: w.branch, taskTitle: 'Renamed since' });
    expect(again.branch).toBe(branch);
    expect((await git(['log', '-1', '--format=%s'], again.dir)).trim()).toBe('WSG-1: Real git');
    // Nothing new: no commit is made, the branch is still the one commit ahead of main.
    const idle = await publishWorkspace(again, { ref: 'WSG-1', title: 'Renamed since', summary: '', existingPrUrl: null, openPullRequest: false });
    expect(idle).toMatchObject({ pushed: true, commits: 1 });
    expect((await git(['log', '--format=%s', branch], bare)).trim().split('\n')).toHaveLength(2);
    // Unfinished work goes in as a WIP commit without a pull request.
    await writeFile(join(again.dir, 'src', 'more.ts'), 'export const y = 2;\n');
    const wip = await publishWorkspace(again, { ref: 'WSG-1', title: 'Renamed since', summary: '', existingPrUrl: null, openPullRequest: false });
    expect(wip).toMatchObject({ pushed: true, commits: 2 });
    expect(await git(['log', '-1', '--format=%s', branch], bare)).toContain('WIP WSG-1');
    await cleanupWorkspace(ws.taskId);
  }, 30_000);

  it('a refused push keeps the checkout, leaks no token, and the next run continues in it', async () => {
    const input = { taskId: ws.taskId, projectId: ws.projectId, projectKey: 'WSG', taskNumber: 2, taskTitle: 'Refused push', agentName: 'Claude', agentEmail: 'claude@test.local', repo: await resolveRepository(ws.projectId) };
    const w = await prepareWorkspace(input);
    expect(w.reused).toBeUndefined();
    await writeFile(join(w.dir, 'src.txt'), 'work worth keeping\n');
    // origin refuses every push, the way a read-only installation does.
    const hook = join(bare, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\necho "remote: Permission to acme/real denied to ordi[bot]." >&2\nexit 1\n');
    await chmod(hook, 0o755);
    let failure: Error | null = null;
    try {
      await publishWorkspace(w, { ref: 'WSG-2', title: 'Refused push', summary: '', existingPrUrl: null });
    } catch (e) { failure = e as Error; }
    expect(failure).not.toBeNull();
    expect(failure!.message).toContain('Permission to acme/real denied');
    expect(failure!.message).not.toContain('basic eC1hY2Nlc3M');
    expect(failure!.message).not.toMatch(/basic [A-Za-z0-9+/=]{20,}/);
    expect(failure!.message).not.toContain('local');
    expect(failure!.message).toContain('[redacted]');
    expect(explainPushError(failure!.message)).toContain('Retry');

    // The worker keeps the checkout; the next run for the task continues in it.
    await cleanupWorkspace(ws.taskId, { keepCheckout: true });
    await expect(stat(join(w.dir, '.git'))).resolves.toBeTruthy();
    const again = await prepareWorkspace({ ...input, existingBranch: w.branch });
    expect(again.reused).toBe(true);
    expect((await git(['log', '-1', '--format=%s'], again.dir)).trim()).toBe('WSG-2: Refused push');
    // Access fixed: the same commits go out.
    await rm(hook);
    const published = await publishWorkspace(again, { ref: 'WSG-2', title: 'Refused push', summary: '', existingPrUrl: null });
    expect(published).toMatchObject({ pushed: true, commits: 1 });
    expect(await git(['log', '-1', '--format=%s', again.branch!], bare)).toContain('WSG-2: Refused push');
    // Pushed now: a later run clones afresh instead of reusing.
    await cleanupWorkspace(ws.taskId, { keepCheckout: true });
    const fresh = await prepareWorkspace({ ...input, existingBranch: w.branch });
    expect(fresh.reused).toBeUndefined();
    await cleanupWorkspace(ws.taskId);
  }, 30_000);

  it('a branch that moved on origin, or a commit the agent rewrote, is replayed on top and still pushed', async () => {
    const input = { taskId: ws.taskId, projectId: ws.projectId, projectKey: 'WSG', taskNumber: 3, taskTitle: 'Diverged', agentName: 'Claude', agentEmail: 'claude@test.local', repo: await resolveRepository(ws.projectId) };
    const w = await prepareWorkspace(input);
    const branch = w.branch!;
    await writeFile(join(w.dir, 'a.txt'), 'a\n');
    // The previous run stopped early: its work went out as a WIP commit.
    expect(await publishWorkspace(w, { ref: 'WSG-3', title: 'Diverged', summary: '', existingPrUrl: null, openPullRequest: false })).toMatchObject({ pushed: true, commits: 1 });
    const wipSha = (await git(['rev-parse', branch], bare)).trim();

    // The agent, back in the same checkout, amends that pushed commit (against the rules) and adds another.
    await writeFile(join(w.dir, 'a.txt'), 'a amended\n');
    await git(['commit', '-a', '--amend', '-m', 'WSG-3: proper message'], w.dir);
    await writeFile(join(w.dir, 'b.txt'), 'b\n');
    await git(['add', 'b.txt'], w.dir);
    await git(['commit', '-m', 'WSG-3: add b'], w.dir);
    // Meanwhile a teammate pushed to the branch.
    const mate = join(root, 'mate');
    await rm(mate, { recursive: true, force: true });
    await git(['clone', '--branch', branch, bare, mate], root);
    await writeFile(join(mate, 'c.txt'), 'c\n');
    await git(['add', 'c.txt'], mate);
    await git(['commit', '-m', 'teammate: add c'], mate);
    await git(['push', 'origin', branch], mate);
    const mateSha = (await git(['rev-parse', branch], bare)).trim();

    const published = await publishWorkspace(w, { ref: 'WSG-3', title: 'Diverged', summary: 'done', existingPrUrl: null, openPullRequest: false });
    expect(published.pushed).toBe(true);
    // Nothing on origin was dropped: the WIP and the teammate's commits are still in the history …
    const history = (await git(['log', '--format=%H', branch], bare)).trim().split('\n');
    expect(history).toContain(wipSha);
    expect(history).toContain(mateSha);
    expect(history[0]).not.toBe(mateSha);
    // … and the agent's work landed on top of them.
    const files = (await git(['ls-tree', '-r', '--name-only', branch], bare)).trim().split('\n').sort();
    expect(files).toEqual(['.gitignore', 'README.md', 'a.txt', 'b.txt', 'c.txt']);
    expect(await git(['show', `${branch}:a.txt`], bare)).toBe('a amended\n');
    expect(await git(['log', '--format=%s', `${mateSha}..${branch}`], bare)).toContain('WSG-3: add b');
    await cleanupWorkspace(ws.taskId);
  }, 30_000);

  it('a divergence that does not replay is reported and the checkout is left on the branch', async () => {
    const input = { taskId: ws.taskId, projectId: ws.projectId, projectKey: 'WSG', taskNumber: 4, taskTitle: 'Conflict', agentName: 'Claude', agentEmail: 'claude@test.local', repo: await resolveRepository(ws.projectId) };
    const w = await prepareWorkspace(input);
    const branch = w.branch!;
    await writeFile(join(w.dir, 'x.txt'), 'one\n');
    await publishWorkspace(w, { ref: 'WSG-4', title: 'Conflict', summary: '', existingPrUrl: null, openPullRequest: false });
    const mate = join(root, 'mate2');
    await git(['clone', '--branch', branch, bare, mate], root);
    // A teammate deleted the file the agent went on editing: no strategy settles that.
    await git(['rm', '-q', 'x.txt'], mate);
    await git(['commit', '-m', 'teammate: drop x'], mate);
    await git(['push', 'origin', branch], mate);
    const mateSha = (await git(['rev-parse', branch], bare)).trim();
    await writeFile(join(w.dir, 'x.txt'), 'three\n');
    await git(['commit', '-am', 'WSG-4: x three'], w.dir);
    await expect(publishWorkspace(w, { ref: 'WSG-4', title: 'Conflict', summary: '', existingPrUrl: null, openPullRequest: false }))
      .rejects.toThrow(/diverged from origin/);
    // The rebase is undone: the checkout is back on the branch, clean, with the agent's commit intact for a retry.
    expect((await git(['rev-parse', '--abbrev-ref', 'HEAD'], w.dir)).trim()).toBe(branch);
    expect(await git(['status', '--porcelain'], w.dir)).toBe('');
    expect((await git(['log', '-1', '--format=%s'], w.dir)).trim()).toBe('WSG-4: x three');
    // Origin was not forced.
    expect((await git(['rev-parse', branch], bare)).trim()).toBe(mateSha);
    await cleanupWorkspace(ws.taskId);
  }, 30_000);

  it('an existing branch name that never reached origin is replaced by a fresh one', async () => {
    const input = { taskId: ws.taskId, projectId: ws.projectId, projectKey: 'WSG', taskNumber: 26, taskTitle: 'Додати відпустки', agentName: 'Claude', agentEmail: 'claude@test.local', repo: await resolveRepository(ws.projectId) };
    const w = await prepareWorkspace({ ...input, existingBranch: 'feature/wsg-26-', suggestedSlug: 'add-leave-days' });
    expect(w.branch).toBe('feature/wsg-26-add-leave-days');
    await cleanupWorkspace(ws.taskId);
    const plain = await prepareWorkspace({ ...input, existingBranch: 'feature/wsg-26-' });
    expect(plain.branch).toBe('feature/wsg-26-dodaty-vidpustky');
    await cleanupWorkspace(ws.taskId);
  }, 30_000);

  it('redactGitError strips the header, its base64 payload and the raw token', () => {
    const repo = { repositoryId: 'r', fullName: 'acme/real', defaultBranch: 'main', provider: 'github', instanceUrl: null, token: 'ghs_secret_token_value', htmlUrl: 'https://github.com' };
    const encoded = Buffer.from('x-access-token:ghs_secret_token_value').toString('base64');
    const message = `Command failed: git -c http.extraheader=AUTHORIZATION: basic ${encoded} push -u origin b\nremote: denied ${encoded} ghs_secret_token_value`;
    const out = redactGitError(message, repo);
    expect(out).not.toContain(encoded);
    expect(out).not.toContain('ghs_secret_token_value');
    expect(out).toContain('AUTHORIZATION: basic [redacted]');
    expect(redactGitError(message, null)).toBe(message);
  });
});

describe('pull request title and description', () => {
  it('the title is the task key and the title on one line, whatever the card carries', () => {
    expect(pullRequestTitle('ORD-26', 'Додати доступну кількість днів відпустки  ')).toBe('ORD-26: Додати доступну кількість днів відпустки');
    expect(pullRequestTitle('ORD-1', '  two\n lines\t here ')).toBe('ORD-1: two lines here');
  });

  it('the description follows the repository template: change, verification, risks, and a link to the task', () => {
    const body = buildPullRequestBody({
      ref: 'ORD-24', taskUrl: 'https://ordi.test/projects/p1/tasks/t1',
      summary: 'Currency pickers offer USD, EUR and UAH.',
      verification: 'pnpm test (387 tests) and the Finance page in both themes.',
      risks: 'A record saved in PLN must keep its currency when edited.',
    });
    expect(body).toBe([
      '## What this changes', '', 'Currency pickers offer USD, EUR and UAH.', '',
      '## How it was verified', '', 'pnpm test (387 tests) and the Finance page in both themes.', '',
      '## What breaks if this is wrong', '', 'A record saved in PLN must keep its currency when edited.', '',
      'Task: [ORD-24](https://ordi.test/projects/p1/tasks/t1)', '',
      '_Opened by an ordi agent._',
    ].join('\n'));
  });

  it('a report without verification says so instead of hiding it; no risks means no section', () => {
    const body = buildPullRequestBody({ ref: 'ORD-9', taskUrl: null, summary: 'Did it.', verification: '  ', risks: null });
    expect(body).toContain('## How it was verified\n\nNot stated by the agent – treat the change as unverified.');
    expect(body).not.toContain('What breaks');
    expect(body).toContain('\n\nTask: ORD-9\n\n_Opened by an ordi agent._');
  });
});

describe('the repository pull request template', () => {
  it('is read from where GitHub looks for it, capped, and quoted into the brief for the agent to answer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ordi-tpl-'));
    expect(await readPullRequestTemplate(dir)).toBeNull();
    await mkdir(join(dir, '.github'), { recursive: true });
    await writeFile(join(dir, '.github', 'pull_request_template.md'), '## What this changes\n\n## How it was verified\n\n- [ ] typecheck\n');
    const template = await readPullRequestTemplate(dir);
    expect(template).toBe('## What this changes\n\n## How it was verified\n\n- [ ] typecheck');
    // GitHub's order: a root file loses to the .github one; on its own it counts.
    await writeFile(join(dir, 'PULL_REQUEST_TEMPLATE.md'), 'root '.repeat(2000));
    expect(await readPullRequestTemplate(dir)).toBe(template);
    await rm(join(dir, '.github'), { recursive: true });
    const long = await readPullRequestTemplate(dir);
    expect(long!.length).toBeLessThan(4100);
    expect(long!.endsWith('[…]')).toBe(true);

    const brief = await buildTaskBrief({
      taskId: ws.taskId, ref: 'WSG-1', title: 'Real git', projectKey: 'WSG', projectName: 'Workspace',
      completionCategory: 'in_review', completionStatusName: null, branch: 'feature/wsg-1', repoFullName: 'acme/real',
      agentName: 'Claude', instructions: '', followUpCommentId: null, connectorSlugs: [], pullRequestTemplate: template,
    });
    expect(brief).toContain('## Pull request template of the repository');
    expect(brief).toContain('> ## How it was verified');
    expect(brief).toContain('> - [ ] typecheck');
    // Without a template the section is absent rather than empty.
    const plain = await buildTaskBrief({
      taskId: ws.taskId, ref: 'WSG-1', title: 'Real git', projectKey: 'WSG', projectName: 'Workspace',
      completionCategory: 'in_review', completionStatusName: null, branch: 'feature/wsg-1', repoFullName: 'acme/real',
      agentName: 'Claude', instructions: '', followUpCommentId: null, connectorSlugs: [], pullRequestTemplate: null,
    });
    expect(plain).not.toContain('Pull request template');
    await rm(dir, { recursive: true, force: true });
  });
});

describe('secrets pasted into the task', () => {
  it('stay out of the branch named from the title, the commit subject and the pull request title', async () => {
    const title = 'Login fails, password: FakePass42';
    expect(pullRequestTitle('WSG-5', title)).toBe(`WSG-5: Login fails, password: ${PASTED_SECRET_MARKER}`);
    const input = { taskId: ws.taskId, projectId: ws.projectId, projectKey: 'WSG', taskNumber: 5, taskTitle: title, agentName: 'Claude', agentEmail: 'claude@test.local', repo: await resolveRepository(ws.projectId) };
    const w = await prepareWorkspace(input);
    // The marker's own words do not land in the branch name either.
    expect(w.branch).toBe('feature/wsg-5-login-fails-password');
    await writeFile(join(w.dir, 'login.ts'), 'export const fixed = true;\n');
    const kept = await publishWorkspace(w, { ref: 'WSG-5', title, summary: '', existingPrUrl: null, openPullRequest: false });
    expect(kept).toMatchObject({ pushed: true, commits: 1 });
    const subject = (await git(['log', '-1', '--format=%s', w.branch!], bare)).trim();
    expect(subject).toBe(`WIP WSG-5: Login fails, password: ${PASTED_SECRET_MARKER} (run stopped early)`);
    const refs = await git(['for-each-ref', '--format=%(refname)'], bare);
    expect(`${refs}${subject}`.toLowerCase()).not.toContain('fakepass42');
    await cleanupWorkspace(ws.taskId);
  }, 30_000);

  it('stay out of the brief: the comment and the description carry the marker, and the rules say what it means', async () => {
    const { db } = getDb();
    // Fake values with the shape of real ones.
    const key = ['sk-ant-', 'api03-FAKEFAKEFAKEFAKE0000000000000000-FAKE'].join(''); // joined so secret scanners do not flag the source
    const password = 'Fake-Staging-Pw-42';
    const doc = (...paragraphs: string[]) => ({ type: 'doc', content: paragraphs.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
    const [comment] = await db.insert(schema.comments).values({
      taskId: ws.taskId, authorId: ws.users.member!.userId,
      body: doc(`Here is the key for the import: ${key}`, 'Ping me on ORD-12 when it is done.'),
    }).returning();
    await db.update(schema.tasks).set({ description: doc('Log in to staging as admin.', `password: ${password}`) }).where(eq(schema.tasks.id, ws.taskId));
    const ctx = {
      taskId: ws.taskId, ref: 'WSG-1', title: 'Real git', projectKey: 'WSG', projectName: 'Workspace',
      completionCategory: 'in_review', completionStatusName: null, branch: 'feature/wsg-1', repoFullName: 'acme/real',
      agentName: 'Claude', instructions: '', followUpCommentId: null, connectorSlugs: [],
    };
    try {
      const brief = await buildTaskBrief(ctx);
      expect(brief).not.toContain(key);
      expect(brief).not.toContain('FAKEFAKE');
      expect(brief).not.toContain(password);
      expect(brief).toContain(`> Here is the key for the import: ${PASTED_SECRET_MARKER}`);
      expect(brief).toContain('> Ping me on ORD-12 when it is done.');
      expect(brief).toContain(`password: ${PASTED_SECRET_MARKER}`);
      expect(brief).toContain('Log in to staging as admin.');

      // A follow-up on that comment quotes it the same way.
      const followUp = await buildTaskBrief({ ...ctx, followUpCommentId: comment!.id });
      expect(followUp).not.toContain(key);
      expect(followUp).toContain(PASTED_SECRET_MARKER);

      for (const rules of [buildRulesOfEngagement(ctx), buildRulesOfEngagement({ ...ctx, secretVars: [{ variable: 'SECRET_IMPORT_KEY', secretName: 'IMPORT_KEY', fieldLabel: 'API key' }] })]) {
        expect(rules).toContain(`Where the brief shows ${PASTED_SECRET_MARKER}`);
        expect(rules).toContain('list_project_secrets and check_project_secret');
        expect(rules).toContain('SECRET_<NAME>');
      }
    } finally {
      await db.delete(schema.comments).where(eq(schema.comments.id, comment!.id));
      await db.update(schema.tasks).set({ description: null }).where(eq(schema.tasks.id, ws.taskId));
    }
  });

  it('stay out of every field a person typed: project, template, status, labels, authors, requester, instructions', async () => {
    const { db } = getDb();
    const key = ['sk-ant-', 'api03-FAKEFAKEFAKEFAKE0000000000000000-FAKE'].join(''); // joined so secret scanners do not flag the source
    const pw = (n: number) => `password: Fake-Field-Pw-${n}`;
    const [task] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, ws.taskId));
    const [status] = await db.select().from(schema.taskStatuses).where(eq(schema.taskStatuses.id, task!.statusId!));
    // A label rule, not a provider key: the provider rules would catch a key anywhere.
    const [label] = await db.insert(schema.labels).values({ name: `ops ${pw(8)}` }).returning();
    await db.insert(schema.taskLabels).values({ taskId: ws.taskId, labelId: label!.id });
    await db.update(schema.taskStatuses).set({ name: `Todo ${pw(1)}` }).where(eq(schema.taskStatuses.id, status!.id));
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, ws.users.member!.userId));
    await db.update(schema.users).set({ name: `Olena ${pw(2)}` }).where(eq(schema.users.id, user!.id));
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Looks good.' }] }] };
    const [comment] = await db.insert(schema.comments).values({ taskId: ws.taskId, authorId: user!.id, body: doc }).returning();
    const ctx = {
      taskId: ws.taskId, ref: 'WSG-1', title: 'Real git', projectKey: 'WSG', projectName: `Workspace ${pw(3)}`,
      completionCategory: 'in_review', completionStatusName: `Review ${pw(4)}`, branch: 'feature/wsg-1', repoFullName: 'acme/real',
      agentName: `Claude ${pw(5)}`, instructions: `Deploy with ${key}`, followUpCommentId: null, connectorSlugs: [],
      requester: { id: user!.id, name: `Olena ${pw(6)}` },
      pullRequestTemplate: `## Checklist\n- [ ] tested\n${pw(7)}`,
    };
    try {
      const brief = await buildTaskBrief(ctx);
      const followUp = await buildTaskBrief({ ...ctx, followUpCommentId: comment!.id });
      const lost = await buildTaskBrief({ ...ctx, followUpCommentId: comment!.id, sessionLost: true });
      const rules = buildRulesOfEngagement(ctx);
      for (const out of [brief, followUp, lost, rules]) {
        expect(out).not.toContain(key);
        expect(out).not.toContain('Fake-Field-Pw');
      }
      expect(brief).toContain(`Project: WSG – Workspace password: ${PASTED_SECRET_MARKER}`);
      expect(brief).toContain(`Current status: Todo password: ${PASTED_SECRET_MARKER}`);
      expect(brief).toContain(`Labels: ops password: ${PASTED_SECRET_MARKER}`);
      expect(brief).toContain(`**Olena password: ${PASTED_SECRET_MARKER}**`);
      expect(brief).toContain(`> - [ ] tested\n> password: ${PASTED_SECRET_MARKER}`);
      expect(followUp).toContain(`Answer Olena password: ${PASTED_SECRET_MARKER} in your closing comment`);
      // Refs, ids and tool names stay as they are.
      expect(brief).toContain('# WSG-1: ');
      expect(followUp).toContain(`mentionUserIds: ["${user!.id}"]`);
      expect(rules).toContain(`user id ${user!.id}`);
      expect(rules).toContain('working on task WSG-1');
      expect(rules).toContain('comment_on_task');
      expect(rules).toContain(`Instructions from the workspace:\nDeploy with ${PASTED_SECRET_MARKER}`);
      expect(rules).toContain(`"Review password: ${PASTED_SECRET_MARKER}"`);
    } finally {
      await db.delete(schema.comments).where(eq(schema.comments.id, comment!.id));
      await db.delete(schema.taskLabels).where(eq(schema.taskLabels.labelId, label!.id));
      await db.delete(schema.labels).where(eq(schema.labels.id, label!.id));
      await db.update(schema.taskStatuses).set({ name: status!.name }).where(eq(schema.taskStatuses.id, status!.id));
      await db.update(schema.users).set({ name: user!.name }).where(eq(schema.users.id, user!.id));
    }
  });
});
