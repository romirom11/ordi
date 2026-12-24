/**
 * Run workspaces (plan 2026-09-05-001, R26, R28): a fresh clone per run under
 * AGENT_WORK_DIR, the task branch checked out, and after a successful run the
 * branch pushed and a pull request opened with the GitHub App installation
 * token. The token never lands in .git/config: every git call that needs it
 * passes it as a one-off extra header.
 *
 * Layout under AGENT_WORK_DIR, keyed by the run's subject so a follow-up or a
 * retry finds the previous run's session. A task may have several agents at
 * once (one active run per task and agent), so a task's directories are per
 * agent (ORD-75): `tasks/<taskId>/agents/<agentUserId>/checkout` is the clone
 * (deleted when the run ends) and `tasks/<taskId>/agents/<agentUserId>/harness`
 * the runtime's own home with the session transcripts (kept, pruned after
 * SESSION_RETENTION_DAYS). A conversation or an automation has one active run
 * and no repository: `conversations/<id>/` and `automations/<id>/` hold a
 * `scratch` directory to start the runtime in and the same `harness` home.
 * An automation's run for an event is one of several side by side: its
 * directory is `automations/<runId>/`, its own (runSubjectOf). A review of a
 * pull request reads one commit in `reviews/<runId>/`, gone when the run ends.
 *
 * Before ORD-75 a task's checkout and harness were `tasks/<taskId>/checkout`
 * and `tasks/<taskId>/harness`, shared by every agent on the task. No run
 * reads, reuses or deletes them any more: they are recovery copies. A run on
 * the task warns in its log when the old checkout holds work no remote has
 * (legacyCheckoutWarning), and the pruner deletes it only once the task has
 * been idle for SESSION_RETENTION_DAYS and it holds no such work. A session
 * in the old harness is not resumed: the agent's next run clones its branch
 * afresh and starts a fresh session, as it does for a session lost any other
 * way.
 *
 * A checkout whose commits reached no remote is kept for the agent's next run.
 * When that run may not work in it, it is moved to
 * `tasks/<taskId>/agents/<agentUserId>/kept/<time>` (setAside) and never
 * published from there by itself: a run sent to fix a review starts from what
 * the forge has, and a run that does not hold the secrets an earlier one had
 * could not tell their values in its commits.
 *
 * Pruning (pruneTaskDirs) never deletes a task's directory as a whole: an
 * agent's directories go only when the database says its last run on the
 * task is old and none is active, while this worker holds the directory, and
 * never with a checkout that holds unpushed work; the task's directory goes
 * once it is empty.
 *
 * Git and the filesystem only. The repository binding - which repository,
 * with what token - arrives from the run backend (`repository.ts` resolves it
 * on the API side), so this module runs in a worker that has no database.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, mkdir, readdir, readFile, rename, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildBranchName, slugifyTitle } from '@ordi/shared';
import { env } from '../../env';
import { logger } from '../../lib/logger';
import { githubApiBase } from '../../lib/github-api';
import { openBitbucketPullRequest } from '../integrations/bitbucket';
import { isUlid, redactPastedSecrets, PASTED_SECRET_MARKER } from './pasted-secrets';

const execFileAsync = promisify(execFile);

export interface RepoBinding {
  repositoryId: string;
  fullName: string;
  defaultBranch: string;
  provider: string;
  instanceUrl: string | null;
  /** Bearer for clone/push and PR creation. */
  token: string;
  /** Web/API base for the provider. */
  htmlUrl: string;
  /** Username git sends with the token; the provider's default when absent. */
  gitUser?: string;
  /** Basic-auth user for REST calls (Bitbucket API token: the account email); Bearer when absent. */
  apiUser?: string;
}

export interface Workspace {
  dir: string;
  repo: RepoBinding | null;
  branch: string | null;
  projectId: string;
  /** The previous run's checkout was kept (its push failed) and is continued. */
  reused?: boolean;
  /** For a run held to a branch as the forge has it (PrepareInput.forgeBranch): the commit that is there. */
  headSha?: string;
  /** Where earlier work no remote has was moved to, out of this run's way. */
  setAside?: string | null;
}

function cloneUrl(repo: RepoBinding): string {
  return `${repo.htmlUrl.replace(/\/$/, '')}/${repo.fullName}.git`;
}

/** `Authorization: basic base64(x-access-token:TOKEN)` – what GitHub expects for app tokens; PATs work the same. */
function authHeader(repo: RepoBinding): string {
  const user = repo.gitUser ?? (repo.provider === 'github' ? 'x-access-token' : 'oauth2');
  return `AUTHORIZATION: basic ${Buffer.from(`${user}:${repo.token}`).toString('base64')}`;
}

export interface GitRunner {
  (args: string[], opts: { cwd: string; repo?: RepoBinding | null }): Promise<{ stdout: string; stderr: string }>;
}

/**
 * HOME for git is a scratch directory outside every checkout and the global
 * and system config are switched off: a `.gitconfig` in the repository
 * (shipped, or written by the agent) must never steer the platform's own
 * push, which carries the installation token.
 */
const gitHome = (): string => join(env.agentWorkDir, '.git-home');

/**
 * execFile puts the whole command line into the error, extra header
 * included: the token (base64 of `x-access-token:TOKEN`) must not reach the
 * run log or the task comment.
 */
export function redactGitError(message: string, repo: RepoBinding | null | undefined): string {
  if (!repo) return message;
  const header = authHeader(repo);
  const encoded = header.slice(header.indexOf('basic ') + 6);
  return message.split(header).join('AUTHORIZATION: basic [redacted]').split(encoded).join('[redacted]').split(repo.token).join('[redacted]');
}

/** A push refused with 403 is almost always the GitHub App installation still on read-only permissions. */
export function explainPushError(message: string): string {
  if (/403|Permission to .* denied/i.test(message)) {
    return `${message.trim()}\n\nThe repository connection has no write access. For a GitHub App, an owner has to accept the updated permissions (GitHub → Settings → Applications → Installed GitHub Apps → the ordi app → review the pending request); for a token, it needs repo write. The commits are kept on this worker: fix the access and press Retry.`;
  }
  return message;
}

const defaultGit: GitRunner = async (args, opts) => {
  const home = gitHome();
  await mkdir(home, { recursive: true });
  // Git's automatic gc and maintenance stay in the foreground: detached, they
  // would leave the worker's process group (setsid), and a run's end could
  // SIGKILL them by directory and leave a stale lock in the checkout (ORD-62).
  const foreground = ['-c', 'gc.autoDetach=false', '-c', 'maintenance.autoDetach=false'];
  const full = [...foreground, ...(opts.repo ? ['-c', `http.extraheader=${authHeader(opts.repo)}`] : []), ...args];
  try {
    const { stdout, stderr } = await execFileAsync('git', full, {
      cwd: opts.cwd, maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', LANG: 'C',
      },
    });
    return { stdout, stderr };
  } catch (e) {
    const err = e as Error & { stderr?: string; code?: number | string };
    const clean = new Error(redactGitError(err.message, opts.repo)) as Error & { stderr?: string; code?: number | string };
    clean.stderr = redactGitError(err.stderr ?? '', opts.repo);
    clean.code = err.code;
    throw clean;
  }
};

let git: GitRunner = defaultGit;

/** Test seam. */
export function setGitRunner(next: GitRunner | null): void {
  git = next ?? defaultGit;
}

/** Sessions of a task nobody touched for this long are deleted. */
export const SESSION_RETENTION_DAYS = 30;

/** What a run belongs to, as far as the worker's directories go. */
export type RunSubjectKind = 'task' | 'conversation' | 'automation' | 'pull_request';
export interface RunSubjectRef { kind: RunSubjectKind; id: string }

const SUBJECT_ROOTS: Record<RunSubjectKind, string> = { task: 'tasks', conversation: 'conversations', automation: 'automations', pull_request: 'reviews' };

/**
 * The directory of one subject: its checkout or scratch directory and its
 * harness home. A conversation's or an automation's id is checked to be a
 * ULID, so an id like `../tasks/x` can never name a path outside its root.
 */
export function subjectDir(subject: RunSubjectRef): string {
  if (subject.kind !== 'task' && !isUlid(subject.id)) throw new Error(`Not a ${subject.kind} id: ${JSON.stringify(subject.id.slice(0, 40))}`);
  return join(env.agentWorkDir, SUBJECT_ROOTS[subject.kind], subject.id);
}

/**
 * HOME / CLAUDE_CONFIG_DIR for the runtime of a conversation or an
 * automation: its next turn resumes its session here. A task's is per agent
 * (harnessDir).
 */
export function subjectHarnessDir(subject: RunSubjectRef): string {
  if (subject.kind === 'task') throw new Error('A task\'s harness home is per agent: use harnessDir');
  return join(subjectDir(subject), 'harness');
}

/**
 * Where a run that is not a task's starts the runtime: a review's checkout,
 * and an empty directory for the others. The same path every turn: Claude
 * Code files sessions by it.
 */
export function scratchDir(subject: RunSubjectRef): string {
  return join(subjectDir(subject), subject.kind === 'pull_request' ? 'checkout' : 'scratch');
}

/**
 * Nothing in the repository, and no setting of this machine, takes part in
 * a review's checkout: no hook runs, no link is made (a link is a file with
 * the target's name in it), no filter such as LFS fetches or executes
 * anything, no submodule is followed.
 */
const REVIEW_GIT_CONFIG = [
  'core.hooksPath=/dev/null', 'core.symlinks=false', 'core.fsmonitor=false', 'submodule.recurse=false',
  'filter.lfs.smudge=', 'filter.lfs.process=', 'filter.lfs.clean=', 'filter.lfs.required=false',
].flatMap((c) => ['-c', c]);

/**
 * The files of one commit for a review to read (plan 2026-12-24-001, R14):
 * fetched by its hash, else through the refs the API named, checked to be
 * that commit, and left without a `.git`.
 */
export async function prepareReviewCheckout(subject: RunSubjectRef, repo: RepoBinding, checkout: { sha: string; refs: string[] }): Promise<string> {
  if (!/^[0-9a-f]{7,64}$/.test(checkout.sha)) throw new Error('The commit to review has no usable hash');
  await mkdir(subjectHarnessDir(subject), { recursive: true });
  const dir = scratchDir(subject);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const run = (args: string[], withToken = false) => git([...REVIEW_GIT_CONFIG, ...args], { cwd: dir, ...(withToken ? { repo } : {}) });
  const resolved = async (rev: string) => (await run(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).catch(() => ({ stdout: '' }))).stdout.trim();
  await run(['init', '--quiet', '--template=']);
  // A short hash (Bitbucket's) cannot be asked for: only a ref brings it.
  const wants = [...(checkout.sha.length >= 40 ? [{ ref: checkout.sha, depth: '1' }] : []), ...checkout.refs.map((ref) => ({ ref, depth: '50' }))];
  let commit = '';
  let last: Error | null = null;
  for (const { ref, depth } of wants) {
    if (ref.startsWith('-')) continue;
    try {
      await run(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth', depth, cloneUrl(repo), ref], true);
    } catch (e) {
      last = e as Error;
      continue;
    }
    const got = await resolved(checkout.sha);
    if (got && got.startsWith(checkout.sha)) { commit = got; break; }
  }
  if (!commit) throw new Error(`The commit ${checkout.sha.slice(0, 12)} could not be fetched${last ? `: ${last.message}` : ': the branch has moved on'}`);
  await run(['checkout', '--quiet', '--force', '--detach', commit]);
  await rm(join(dir, '.git'), { recursive: true, force: true });
  return dir;
}

/** An empty harness home for the next attempt of a review: nothing an earlier one was told is there to go on with. */
export async function resetReviewHarness(subject: RunSubjectRef): Promise<void> {
  if (subject.kind !== 'pull_request') throw new Error('Only a review starts with an empty harness home');
  const dir = subjectHarnessDir(subject);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

/** A review leaves nothing behind: no checkout of somebody's code, no transcript. */
export async function removeReviewDir(subject: RunSubjectRef): Promise<void> {
  if (subject.kind !== 'pull_request') throw new Error('Only a review\'s directory is removed with its run');
  await rm(subjectDir(subject), { recursive: true, force: true });
}

/** A review's directory a stopped worker left goes after this long: far longer than any run. */
const REVIEW_LEFTOVER_MS = 2 * 86_400_000;

/** The working directory of a conversation or automation run: no repository, no checkout. */
export async function prepareScratch(subject: RunSubjectRef): Promise<string> {
  await mkdir(subjectHarnessDir(subject), { recursive: true });
  const dir = scratchDir(subject);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Retention counts from the last run of the subject, not from the first transcript write. */
export async function touchSubjectDir(subject: RunSubjectRef): Promise<void> {
  const now = new Date();
  await utimes(subjectDir(subject), now, now).catch(() => {});
}

export function taskDir(taskId: string): string {
  return subjectDir({ kind: 'task', id: taskId });
}

/** One agent on one task: what a task's directories are keyed by (ORD-75). */
export interface TaskAgentRef { taskId: string; agentUserId: string }

/** Where the agents of a task keep their directories. */
const TASK_AGENTS = 'agents';

/**
 * One agent's directory on a task: its checkout and its harness home. The
 * agent's id names a path, so it must be one plain segment.
 */
export function taskAgentDir(ref: TaskAgentRef): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(ref.agentUserId)) throw new Error(`Not an agent id: ${JSON.stringify(ref.agentUserId.slice(0, 40))}`);
  return join(taskDir(ref.taskId), TASK_AGENTS, ref.agentUserId);
}

export function checkoutDir(ref: TaskAgentRef): string {
  return join(taskAgentDir(ref), 'checkout');
}

/** HOME / CLAUDE_CONFIG_DIR for the runtime: session transcripts live here, so each agent resumes its own. */
export function harnessDir(ref: TaskAgentRef): string {
  return join(taskAgentDir(ref), 'harness');
}

/** The task checkout every agent shared before ORD-75. */
export function legacyCheckoutDir(taskId: string): string {
  return join(taskDir(taskId), 'checkout');
}

/** What a checkout holds that no remote has. */
export interface LocalWork {
  /** Commits on a local branch that no remote-tracking ref has. */
  commits: number;
  stashed: boolean;
  /** Uncommitted changes: modified, staged or untracked (not ignored) files. */
  dirty: boolean;
  /** Git could not tell: everything is taken to be there. */
  unknown?: boolean;
}

/** The local-only work in a checkout; null when it is not a git checkout. */
export async function localWork(dir: string): Promise<LocalWork | null> {
  try { await stat(join(dir, '.git')); } catch { return null; }
  try {
    const commits = await git(['rev-list', '--count', '--branches', '--not', '--remotes'], { cwd: dir });
    const stash = await git(['for-each-ref', '--format=%(refname)', 'refs/stash'], { cwd: dir });
    const status = await git(['status', '--porcelain', '--untracked-files=normal'], { cwd: dir });
    return { commits: Number(commits.stdout.trim() || 0), stashed: Boolean(stash.stdout.trim()), dirty: Boolean(status.stdout.trim()) };
  } catch {
    return { commits: 0, stashed: false, dirty: false, unknown: true };
  }
}

/** True when deleting the checkout would lose work no remote has. */
export function holdsWork(work: LocalWork | null): boolean {
  return Boolean(work && (work.unknown || work.commits > 0 || work.stashed || work.dirty));
}

/**
 * A warning for the run log when the task's old shared checkout holds work no
 * remote has, or null. Nothing touches that checkout; a person recovers the
 * work from it by hand.
 */
export async function legacyCheckoutWarning(taskId: string): Promise<string | null> {
  const dir = legacyCheckoutDir(taskId);
  const work = await localWork(dir);
  if (!work || !holdsWork(work)) return null;
  const what = work.commits > 0 || work.unknown ? 'has commits not on origin' : 'has uncommitted changes';
  return `The old shared checkout at ${dir} ${what}; recover them by hand, see docs/operations.md`;
}

/**
 * The part of a new branch's name that tells one agent's branch from
 * another's on the same task: the agent's name and the end of its id, as in
 * its email (`ada-k3x9p2`).
 */
export function agentBranchHandle(agent: { id: string; name: string }): string {
  return [slugifyTitle(agent.name, 20), agent.id.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')].filter(Boolean).join('-');
}

/**
 * Where a run works and where the runtime keeps its home: a task's are its
 * agent's own (ORD-75), a conversation's or an automation's the subject's.
 */
export function runDirs(subject: RunSubjectRef, agentUserId: string): { workDir: string; harnessDir: string } {
  if (subject.kind !== 'task') return { workDir: scratchDir(subject), harnessDir: subjectHarnessDir(subject) };
  const ref = { taskId: subject.id, agentUserId };
  return { workDir: checkoutDir(ref), harnessDir: harnessDir(ref) };
}

export interface PrepareInput {
  taskId: string;
  /** The agent the run belongs to: the checkout and the harness home are its own. */
  agentUserId: string;
  projectId: string;
  projectKey: string;
  taskNumber: number;
  taskTitle: string;
  /** A previous run's branch to continue on (follow-ups); used only if it exists on origin or in a kept checkout. */
  existingBranch?: string | null;
  /** An English slug for a new branch (from the runtime); the title is transliterated otherwise. */
  suggestedSlug?: string | null;
  /**
   * Set when another agent works on the task too: ends a new branch's name,
   * so the two agents never push to one branch (agentBranchHandle).
   */
  branchHandle?: string | null;
  agentName: string;
  agentEmail: string;
  /** The project's repository with a token that can clone; null for a task without one. */
  repo: RepoBinding | null;
  /** The run this is for: a run claimed again continues in what it left itself. */
  runId?: string;
  /**
   * Set for a run sent to fix the agent's own pull request: it works on this
   * branch as the forge has it now, and on nothing an earlier run left here.
   */
  forgeBranch?: string | null;
  /** Marks of the project secrets the run holds (RunBundle.secrets): it continues only in a checkout no run with others worked in. */
  secretMarks?: readonly string[];
}

/** Whose checkout it is, in its .git: the last run in it, and the marks of every secret a run in it held. */
interface CheckoutNote { runId: string | null; secrets: string[] }
const noteFile = (dir: string): string => join(dir, '.git', 'ordi-checkout.json');

async function readNote(dir: string): Promise<CheckoutNote | null> {
  try {
    const note = JSON.parse(await readFile(noteFile(dir), 'utf8')) as CheckoutNote;
    return Array.isArray(note.secrets) ? note : null;
  } catch {
    return null;
  }
}

/** Written before the runtime starts: what an earlier run's commits may hold stays noted. */
async function writeNote(dir: string, input: PrepareInput): Promise<void> {
  const before = await readNote(dir);
  const note: CheckoutNote = { runId: input.runId ?? null, secrets: [...new Set([...(before?.secrets ?? []), ...(input.secretMarks ?? [])])] };
  await mkdir(dirname(noteFile(dir)), { recursive: true });
  await writeFile(noteFile(dir), JSON.stringify(note));
}

/** Where an agent's unpublished work on a task waits when a run could not continue in it. */
export function keptDir(ref: TaskAgentRef): string {
  return join(taskAgentDir(ref), 'kept');
}
/** The checkouts set aside, newest first. */
async function keptCheckouts(ref: TaskAgentRef): Promise<string[]> {
  const names = await readdir(keptDir(ref)).catch(() => [] as string[]);
  return names.sort().reverse().map((name) => join(keptDir(ref), name));
}

/**
 * Empties the place of the agent's checkout. Commits and stashes no remote
 * has are moved aside, not deleted. `uncommitted`: another run's uncommitted
 * changes too. Returns where they went.
 */
async function setAside(ref: TaskAgentRef, opts: { runId?: string; uncommitted: boolean }): Promise<string | null> {
  const dir = checkoutDir(ref);
  const work = await localWork(dir);
  const note = await readNote(dir);
  // Without a note and unreadable: a clone that was cut off, which held nothing yet.
  const keep = work && (work.commits > 0 || work.stashed || (work.unknown && note)
    || (opts.uncommitted && work.dirty && !(note && opts.runId && note.runId === opts.runId)));
  if (!keep) {
    await rm(dir, { recursive: true, force: true });
    return null;
  }
  const to = join(keptDir(ref), String(Date.now()));
  await mkdir(keptDir(ref), { recursive: true });
  await rename(dir, to);
  return to;
}

/** True when the agent's checkout holds work no remote has: a run that ended before publishing leaves it. */
export async function holdsUnpublished(ref: TaskAgentRef): Promise<boolean> {
  const dir = checkoutDir(ref);
  const work = await localWork(dir);
  // A clone that was cut off has no note, and nothing in it yet.
  return work?.unknown ? Boolean(await readNote(dir)) : holdsWork(work);
}

/** Whether the run may continue in what the checkout holds: this repository, commits nobody else has, and no secret the run could not recognise in them. */
async function continues(dir: string, branch: string, repo: RepoBinding, held: readonly string[]): Promise<boolean> {
  try {
    await stat(join(dir, '.git'));
    const note = await readNote(dir);
    if (!note || note.secrets.some((mark) => !held.includes(mark))) return false;
    if ((await git(['remote', 'get-url', 'origin'], { cwd: dir })).stdout.trim() !== cloneUrl(repo)) return false;
    await git(['rev-parse', '--verify', '--quiet', branch], { cwd: dir });
    const unpushed = await git(['rev-list', '--count', branch, '--not', '--remotes=origin'], { cwd: dir });
    return Number(unpushed.stdout.trim() || 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Brings back a checkout that was set aside, when the run may continue in it
 * and the branch has not moved on without it: a Retry finds the commits of a
 * refused push although a review was answered in between.
 */
async function bringBack(ref: TaskAgentRef, branch: string, repo: RepoBinding, held: readonly string[]): Promise<boolean> {
  for (const from of await keptCheckouts(ref)) {
    if (!await continues(from, branch, repo, held)) continue;
    try {
      const remote = await git(['ls-remote', '--heads', 'origin', branch], { cwd: from, repo });
      if (remote.stdout.trim()) {
        await git(['fetch', '--depth', '50', 'origin', branch], { cwd: from, repo });
        await git(['merge-base', '--is-ancestor', 'FETCH_HEAD', branch], { cwd: from });
      }
    } catch {
      continue;
    }
    await setAside(ref, { uncommitted: false });
    await rename(from, checkoutDir(ref));
    await removeIfEmpty(keptDir(ref));
    return true;
  }
  return false;
}

/**
 * A checkout left behind by a run whose push failed still holds the commits
 * nobody else has. If it is intact and ahead of every remote ref, the next
 * run continues in it (after refreshing origin) instead of cloning afresh.
 */
async function reuseCheckout(ref: TaskAgentRef, branch: string, repo: RepoBinding, held: readonly string[]): Promise<boolean> {
  const dir = checkoutDir(ref);
  if (!await continues(dir, branch, repo, held) && !await bringBack(ref, branch, repo, held)) return false;
  try {
    await git(['fetch', '--depth', '50', 'origin', repo.defaultBranch], { cwd: dir, repo });
    await git(['checkout', branch], { cwd: dir });
    return true;
  } catch {
    return false;
  }
}

/**
 * What Claude Code may create inside a checkout that is never the run's work:
 * a subagent's own worktree (Agent with isolation, which a task run's hook
 * refuses, or a repository's subagent definition that asks for one). In the
 * checkout's .git/info/exclude rather than in UNWANTED_UNTRACKED: git itself
 * then leaves it out, so neither the platform's commit nor the agent's own
 * `git add -A` takes a nested worktree in as a submodule-like gitlink.
 */
const HARNESS_EXCLUDES = ['.claude/worktrees/'];

/** Adds HARNESS_EXCLUDES to the checkout's .git/info/exclude, once. */
async function excludeHarnessDirs(dir: string): Promise<void> {
  const file = join(dir, '.git', 'info', 'exclude');
  const current = await readFile(file, 'utf8').catch(() => '');
  const lines = current.split('\n').map((l) => l.trim());
  const missing = HARNESS_EXCLUDES.filter((l) => !lines.includes(l));
  if (!missing.length) return;
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}# ordi: the agent harness's own directories\n${missing.join('\n')}\n`);
}

/** R26: fresh clone (or an empty scratch dir) with the task branch checked out. */
export async function prepareWorkspace(input: PrepareInput): Promise<Workspace> {
  const ref = { taskId: input.taskId, agentUserId: input.agentUserId };
  const dir = checkoutDir(ref);
  await mkdir(harnessDir(ref), { recursive: true });
  const repo = input.repo;
  // The title is pushed as the branch name: without pasted secrets, and
  // without the marker's own words in their place.
  const titleForBranch = redactPastedSecrets(input.taskTitle).split(PASTED_SECRET_MARKER).join(' ');
  const baseName = buildBranchName({ key: input.projectKey, number: input.taskNumber, title: input.suggestedSlug || titleForBranch });
  const freshName = input.branchHandle ? `${baseName}-${input.branchHandle}` : baseName;
  const held = input.secretMarks ?? [];
  const forgeBranch = input.forgeBranch ?? null;
  if (repo && forgeBranch) {
    // Claimed again (parked, or its worker was lost): what it left here itself started from the right commit.
    const own = input.runId && (await readNote(dir))?.runId === input.runId && await continues(dir, forgeBranch, repo, held);
    if (own) {
      await git(['checkout', forgeBranch], { cwd: dir });
      await git(['fetch', '--depth', '50', 'origin', forgeBranch], { cwd: dir, repo });
      const headSha = (await git(['rev-parse', 'FETCH_HEAD'], { cwd: dir })).stdout.trim();
      return { dir, repo, branch: forgeBranch, projectId: input.projectId, reused: true, headSha };
    }
  } else if (repo && input.existingBranch && await reuseCheckout(ref, input.existingBranch, repo, held)) {
    await excludeHarnessDirs(dir);
    await writeNote(dir, input);
    return { dir, repo, branch: input.existingBranch, projectId: input.projectId, reused: true };
  }
  const aside = await setAside(ref, { runId: input.runId, uncommitted: Boolean(forgeBranch) });
  await mkdir(dir, { recursive: true });
  if (!repo) return { dir, repo: null, branch: null, projectId: input.projectId, setAside: aside };

  await git(['clone', '--depth', '50', '--no-single-branch', '--branch', repo.defaultBranch, cloneUrl(repo), dir], { cwd: env.agentWorkDir, repo });
  await git(['config', 'user.name', input.agentName], { cwd: dir });
  await git(['config', 'user.email', input.agentEmail], { cwd: dir });
  await excludeHarnessDirs(dir);
  await writeNote(dir, input);
  // Continue a branch that already exists on origin (follow-up, retry). A
  // name from a run that never pushed is not worth keeping: the branch is
  // named afresh, which also drops names left broken by an older release.
  const wanted = forgeBranch ?? input.existingBranch ?? freshName;
  const remote = await git(['ls-remote', '--heads', 'origin', wanted], { cwd: dir, repo }).catch(() => ({ stdout: '', stderr: '' }));
  if (remote.stdout.trim()) {
    await git(['fetch', '--depth', '50', 'origin', `${wanted}:${wanted}`], { cwd: dir, repo });
    await git(['checkout', wanted], { cwd: dir });
    const headSha = forgeBranch ? (await git(['rev-parse', wanted], { cwd: dir })).stdout.trim() : undefined;
    return { dir, repo, branch: wanted, projectId: input.projectId, setAside: aside, ...(headSha ? { headSha } : {}) };
  }
  if (forgeBranch) throw new Error(`The pull request's branch ${forgeBranch} is not in ${repo.fullName}`);
  await git(['checkout', '-b', freshName], { cwd: dir });
  return { dir, repo, branch: freshName, projectId: input.projectId, setAside: aside };
}

export interface PublishResult {
  pushed: boolean;
  prUrl: string | null;
  /** Commits ahead of the default branch; null when git could not tell (the branch was pushed anyway). */
  commits: number | null;
}

/**
 * Left-overs that must never ride into a pull request: dependency and build
 * trees, caches, env files, logs. Tracked files always go in (`git add -u`);
 * untracked ones only when they pass this filter, and not by the hundreds.
 */
const UNWANTED_UNTRACKED = /(^|\/)(node_modules|dist|build|out|coverage|target|__pycache__|\.venv|venv|\.next|\.turbo|\.cache|\.pytest_cache|\.mypy_cache)\/|(^|\/)\.env(\.[^/]*)?$|\.(log|tmp|swp)$|(^|\/)\.DS_Store$/;
const MAX_UNTRACKED = 500;

export interface StageResult {
  staged: boolean;
  skipped: string[];
}

/** Stage what the agent changed: tracked modifications, plus untracked files that are not junk. */
export async function stageChanges(dir: string): Promise<StageResult> {
  await git(['add', '-u'], { cwd: dir });
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: dir });
  const untracked = status.stdout.split('\0').filter((l) => l.startsWith('?? ')).map((l) => l.slice(3));
  const skipped = untracked.filter((p) => UNWANTED_UNTRACKED.test(p));
  let keep = untracked.filter((p) => !UNWANTED_UNTRACKED.test(p));
  if (keep.length > MAX_UNTRACKED) {
    logger.warn({ dir, count: keep.length }, 'too many untracked files; none staged');
    skipped.push(...keep);
    keep = [];
  }
  for (let i = 0; i < keep.length; i += 200) {
    await git(['add', '--', ...keep.slice(i, i + 200)], { cwd: dir });
  }
  const staged = await git(['diff', '--cached', '--name-only'], { cwd: dir });
  return { staged: Boolean(staged.stdout.trim()), skipped };
}

/** Where GitHub (and the other forges) look for a pull request template, in GitHub's order. */
const PR_TEMPLATE_PATHS = [
  '.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md',
  'pull_request_template.md', 'PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md', 'docs/PULL_REQUEST_TEMPLATE.md',
];
const PR_TEMPLATE_MAX_CHARS = 4000;

/**
 * The repository's own pull request template, if it has one, so the brief can
 * ask the agent to answer what the repository asks for. The platform still
 * writes the description in its own shape: the template goes to the agent,
 * not into the pull request. Capped so a long template cannot crowd the brief.
 */
export async function readPullRequestTemplate(dir: string): Promise<string | null> {
  for (const rel of PR_TEMPLATE_PATHS) {
    let text: string;
    try { text = (await readFile(join(dir, rel), 'utf8')).trim(); } catch { continue; }
    if (!text) continue;
    return text.length > PR_TEMPLATE_MAX_CHARS ? `${text.slice(0, PR_TEMPLATE_MAX_CHARS)}\n[…]` : text;
  }
  return null;
}

/**
 * `ORD-24: Title` – the task title collapsed to one line, so a trailing space
 * in the card never lands in git, and without pasted secrets: it becomes the
 * commit subject the agent reads in `git log` and the pull request's title.
 */
export function pullRequestTitle(ref: string, title: string): string {
  return `${ref}: ${redactPastedSecrets(title).replace(/\s+/g, ' ').trim()}`;
}

export interface PullRequestReport {
  summary: string;
  verification: string | null;
  risks: string | null;
  /** The task in ordi, for the reviewer who starts from GitHub. */
  taskUrl: string | null;
  ref: string;
}

/**
 * The pull request description in the shape of the repository's own
 * `.github/pull_request_template.md`: what changed, how it was verified, and
 * what breaks if it is wrong, each from its own field of the agent's report
 * rather than one paragraph written for the task comment. The template's
 * checklist is left out – nobody ticks boxes on the agent's behalf – and a
 * missing verification is said outright instead of being glossed over.
 */
export function buildPullRequestBody(r: PullRequestReport): string {
  const para = (text: string | null, fallback: string) => (text?.trim() || fallback);
  const sections = [
    `## What this changes\n\n${para(r.summary, '(the agent gave no summary)')}`,
    `## How it was verified\n\n${para(r.verification, 'Not stated by the agent – treat the change as unverified.')}`,
  ];
  if (r.risks?.trim()) sections.push(`## What breaks if this is wrong\n\n${r.risks.trim()}`);
  sections.push(r.taskUrl ? `Task: [${r.ref}](${r.taskUrl})` : `Task: ${r.ref}`);
  sections.push('_Opened by an ordi agent._');
  return sections.join('\n\n');
}

/** R28: commit leftovers, push, open (or find) the pull request. */
export async function publishWorkspace(ws: Workspace, input: {
  ref: string; title: string; summary: string; existingPrUrl: string | null;
  /** The rest of the agent's report, for the pull request description. */
  verification?: string | null;
  risks?: string | null;
  taskUrl?: string | null;
  /** False preserves work from a run that stopped early: push the branch, open no pull request. */
  openPullRequest?: boolean;
  /**
   * A fresh binding for the push. Installation tokens live an hour and the
   * clone may be older than that by now; without this the one from the
   * clone is used.
   */
  refreshRepo?: () => Promise<RepoBinding | null>;
  /** Project secrets the run held: a branch carrying one of their values is not pushed (plan R27). */
  forbiddenValues?: { variable: string; value: string }[];
  /**
   * Told the commit right before it is pushed: the forge's delivery for it
   * can arrive while the push is still returning, and is matched by it.
   */
  beforePush?: (headSha: string) => Promise<void>;
}): Promise<PublishResult> {
  if (!ws.repo || !ws.branch) return { pushed: false, prUrl: null, commits: 0 };
  const { branch, dir } = ws;
  const fresh = input.refreshRepo ? await input.refreshRepo().catch(() => null) : null;
  const repo = fresh && fresh.repositoryId === ws.repo.repositoryId ? fresh : ws.repo;
  const openPr = input.openPullRequest ?? true;
  const stage = await stageChanges(dir);
  if (stage.skipped.length) logger.info({ dir, skipped: stage.skipped.slice(0, 20), count: stage.skipped.length }, 'untracked files left out of the commit');
  if (stage.staged) {
    const subject = pullRequestTitle(input.ref, input.title);
    await git(['commit', '-m', openPr ? subject : `WIP ${subject} (run stopped early)`], { cwd: dir });
  }
  const originTip = await reconcileWithOrigin(dir, branch, repo);
  const commits = await commitsAhead(dir, repo.defaultBranch, branch);
  if (commits === 0) return { pushed: false, prUrl: input.existingPrUrl, commits: 0 };
  await assertNoSecretsInBranch(dir, repo.defaultBranch, branch, input.forbiddenValues ?? []);
  if (input.beforePush) {
    // Nothing new since origin: its tip may be a teammate's commit, not this run's.
    // The work matters more than knowing whose it is: a report that fails does not stop the push.
    try {
      const headSha = (await git(['rev-parse', branch], { cwd: dir })).stdout.trim();
      if (/^[0-9a-f]{40,64}$/.test(headSha) && headSha !== originTip) await input.beforePush(headSha);
    } catch (e) {
      logger.warn({ err: e, dir, branch }, 'could not report the commit about to be pushed');
    }
  }
  await git(['push', '-u', 'origin', branch], { cwd: dir, repo });
  if (input.existingPrUrl || !openPr) return { pushed: true, prUrl: input.existingPrUrl, commits };
  if (repo.provider !== 'github' && repo.provider !== 'bitbucket') return { pushed: true, prUrl: null, commits };
  const pr = {
    head: branch, base: repo.defaultBranch, title: pullRequestTitle(input.ref, input.title),
    body: buildPullRequestBody({ summary: input.summary, verification: input.verification ?? null, risks: input.risks ?? null, taskUrl: input.taskUrl ?? null, ref: input.ref }),
  };
  const prUrl = repo.provider === 'bitbucket'
    ? await openBitbucketPullRequest({ token: repo.token, email: repo.apiUser }, repo.fullName, pr).catch((e: unknown) => {
      logger.warn({ err: e instanceof Error ? e.message : e, repo: repo.fullName }, 'pull request creation failed');
      return null;
    })
    : await openGithubPullRequest(repo, pr);
  return { pushed: true, prUrl, commits };
}

/**
 * The branch on origin can be ahead of the checkout by the time we push: a
 * previous run's unfinished work went out as a WIP commit, a teammate
 * pushed, or the agent rewrote a commit that was already pushed (an amend,
 * a rebase) despite the rules. A plain push is then refused as
 * non-fast-forward and the run fails with the work stranded on the worker.
 * The local commits are replayed on top of origin's tip instead, so nothing
 * on origin leaves the history. Where a hunk conflicts, the local commit
 * wins (`-X theirs`): the checkout is the agent's latest word on that file,
 * and a rewritten commit (same file added on both sides) does not replay
 * otherwise. What the merge strategy cannot settle (a file changed here and
 * deleted there) is undone and reported: forcing would drop what is on
 * origin. Returns origin's tip, or null for a branch not there yet.
 */
async function reconcileWithOrigin(dir: string, branch: string, repo: RepoBinding): Promise<string | null> {
  const remote = await git(['ls-remote', '--heads', 'origin', branch], { cwd: dir, repo }).catch(() => ({ stdout: '', stderr: '' }));
  if (!remote.stdout.trim()) return null; // nothing on origin yet: a plain push creates the branch
  await git(['fetch', '--depth', '50', 'origin', branch], { cwd: dir, repo });
  const tip = (await git(['rev-parse', 'FETCH_HEAD'], { cwd: dir })).stdout.trim();
  const contained = await git(['merge-base', '--is-ancestor', tip, branch], { cwd: dir }).then(() => true, () => false);
  if (contained) return tip;
  logger.info({ dir, branch, tip }, 'branch diverged from origin; replaying local commits on top');
  try {
    await git(['rebase', '-X', 'theirs', tip, branch], { cwd: dir });
    return tip;
  } catch (e) {
    await git(['rebase', '--abort'], { cwd: dir }).catch(() => {});
    await git(['checkout', branch], { cwd: dir }).catch(() => {});
    throw new Error(`Branch ${branch} has diverged from origin and the local commits do not replay on top of it: ${(e as Error).message}`);
  }
}

/**
 * How far the branch is ahead. A failing rev-list (stale default branch
 * name, shallow grafts without a merge base) must not read as "nothing to
 * push": null means unknown, and the caller pushes.
 */
/** Thrown instead of pushing a branch that carries a project secret's value; names the variable, never the value. */
export class SecretInBranchError extends Error {
  constructor(readonly variables: string[]) {
    super(`The branch contains the value of ${variables.join(', ')} (a project secret), so it was not pushed. Remove it from the commits and read the value from the environment instead.`);
  }
}

/**
 * Plan R27: the commits about to be pushed – their messages and every line
 * they add or remove – must not contain a value from the run's secrets.
 * Values shorter than 8 characters are skipped, as the log scrubbing does:
 * too short to tell from ordinary text.
 */
async function assertNoSecretsInBranch(dir: string, defaultBranch: string, branch: string, forbidden: { variable: string; value: string }[]): Promise<void> {
  const watch = forbidden.filter((f) => f.value.length >= 8);
  if (!watch.length) return;
  // The content as stored, not as the repository would like it shown: no
  // .gitattributes (binary, -diff), no textconv or external diff drivers, and
  // merge commits diffed against each parent.
  // Replace refs off too: they could show the scan other objects than the ones pushed.
  const show = ['--no-replace-objects', '-c', 'core.attributesFile=/dev/null', 'log', '-p', '--root', '--text', '--no-textconv', '--no-ext-diff', '-m', '--no-color', '--format=%B'];
  let patch: string;
  try {
    patch = (await git([...show, `origin/${defaultBranch}..${branch}`], { cwd: dir })).stdout;
  } catch {
    patch = (await git([...show, branch, '--not', '--remotes=origin'], { cwd: dir })).stdout;
  }
  const found = watch.filter((f) => patch.includes(f.value)).map((f) => f.variable);
  if (found.length) throw new SecretInBranchError([...new Set(found)]);
}

async function commitsAhead(dir: string, defaultBranch: string, branch: string): Promise<number | null> {
  try {
    const ahead = await git(['rev-list', '--count', `origin/${defaultBranch}..${branch}`], { cwd: dir });
    return Number(ahead.stdout.trim() || 0);
  } catch {
    try {
      const ahead = await git(['rev-list', '--count', branch, '--not', '--remotes=origin'], { cwd: dir });
      return Number(ahead.stdout.trim() || 0);
    } catch (e) {
      logger.warn({ err: e, dir, branch }, 'could not count commits ahead; pushing anyway');
      return null;
    }
  }
}

async function openGithubPullRequest(repo: RepoBinding, pr: { head: string; base: string; title: string; body: string }): Promise<string | null> {
  const api = githubApiBase(repo.htmlUrl);
  const headers = { Authorization: `Bearer ${repo.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'ordi-agents' };
  const owner = repo.fullName.split('/')[0];
  // An open PR for this branch already exists (follow-up on a reviewed branch).
  const existing = await fetch(`${api}/repos/${repo.fullName}/pulls?head=${encodeURIComponent(`${owner}:${pr.head}`)}&state=open`, { headers });
  if (existing.ok) {
    const list = (await existing.json()) as { html_url?: string }[];
    if (list[0]?.html_url) return list[0].html_url;
  }
  const res = await fetch(`${api}/repos/${repo.fullName}/pulls`, {
    method: 'POST', headers,
    body: JSON.stringify({ title: pr.title, head: pr.head, base: pr.base, body: pr.body }),
  });
  if (!res.ok) {
    logger.warn({ status: res.status, repo: repo.fullName }, 'pull request creation failed');
    return null;
  }
  const data = (await res.json()) as { html_url?: string };
  return data.html_url ?? null;
}

/** The agent's checkout on the task goes; its harness home stays so its next run can resume the session. */
export async function cleanupWorkspace(ref: TaskAgentRef, opts: { keepCheckout?: boolean } = {}): Promise<void> {
  const dir = checkoutDir(ref);
  if (!opts.keepCheckout) {
    try { await stat(dir); } catch { return; }
    await rm(dir, { recursive: true, force: true }).catch((e) => logger.warn({ err: e, dir }, 'workspace cleanup failed'));
  }
  // The old shared directories' retention counts from the task's last run.
  await touchSubjectDir({ kind: 'task', id: ref.taskId });
}

/** What the pruner needs from the worker that runs it. */
export interface PruneGuards {
  /**
   * The database's word on agents' directories, in order: true when the
   * agent has no active run on the task and its last run there is older than
   * the cutoff. Throws when it cannot say; nothing of an agent is pruned then.
   */
  agentDirsPrunable(dirs: TaskAgentRef[]): Promise<boolean[]>;
  /**
   * Runs `fn` while this worker holds `workDir` for it, so no run of the
   * worker takes the directory meanwhile; undefined, without running it,
   * when a run holds it already.
   */
  whileHeld<T>(workDir: string, fn: () => Promise<T>): Promise<T | undefined>;
  /** True when a run of this worker holds a directory under `dir`. */
  holdsUnder(dir: string): boolean;
}

const isSegment = (name: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(name);

async function mtimeOf(path: string): Promise<Date | null> {
  try { return (await stat(path)).mtime; } catch { return null; }
}

/** Removes an empty directory; anything else (not empty, gone) leaves it as it is. */
async function removeIfEmpty(dir: string): Promise<void> {
  await rmdir(dir).catch(() => {});
}

/**
 * Prune the work directory. Returns how many directories went (agents'
 * directories, old shared entries, conversations and automations).
 *
 * - An agent's directory on a task goes only when the database says so
 *   (guards.agentDirsPrunable), asked again while this worker holds it, and
 *   not when its checkout holds unpushed work. A worker elsewhere on the same
 *   volume holds no hold here: its run is active in the database, so the
 *   answer is no.
 * - The old shared checkout and harness go once the task has been idle for
 *   the retention period (its directory's time, as before ORD-75), the
 *   checkout only when it holds no work no remote has.
 * - A task's directory is never deleted as a whole: it goes once it is empty.
 * - A conversation's or an automation's directory goes when its last run is
 *   older than the cutoff and no run of this worker holds it. A review's is
 *   removed with its run; one a stopped worker left goes after two days.
 */
export async function pruneTaskDirs(olderThan: Date, guards: PruneGuards): Promise<number> {
  let removed = 0;
  for (const kind of ['conversation', 'automation', 'pull_request'] as const) {
    const cutoff = kind === 'pull_request' ? new Date(Math.max(olderThan.getTime(), Date.now() - REVIEW_LEFTOVER_MS)) : olderThan;
    const root = join(env.agentWorkDir, SUBJECT_ROOTS[kind]);
    let entries: string[];
    try { entries = await readdir(root); } catch { continue; }
    for (const name of entries) {
      let scratch: string;
      try { scratch = scratchDir({ kind, id: name }); } catch { continue; }
      const dir = dirname(scratch);
      const mtime = await mtimeOf(dir);
      if (!mtime || mtime >= cutoff) continue;
      const went = await guards.whileHeld(scratch, async () => {
        await rm(dir, { recursive: true, force: true });
        return true;
      }).catch((e) => { logger.warn({ err: e, dir }, 'agent subject dir prune failed'); return false; });
      if (went) removed += 1;
    }
  }

  const root = join(env.agentWorkDir, SUBJECT_ROOTS.task);
  let taskNames: string[];
  try { taskNames = await readdir(root); } catch { return removed; }
  const tasks: { id: string; dir: string; agents: string[] }[] = [];
  for (const id of taskNames) {
    const dir = join(root, id);
    const agents = await readdir(join(dir, TASK_AGENTS)).catch(() => [] as string[]);
    tasks.push({ id, dir, agents: agents.filter(isSegment) });
  }

  // The database's first word, in batches; asked again for each before it goes.
  const refs = tasks.flatMap((t) => t.agents.map((agentUserId) => ({ taskId: t.id, agentUserId })));
  const prunable = new Set<string>();
  const keyOf = (r: TaskAgentRef) => `${r.taskId}/${r.agentUserId}`;
  try {
    for (let i = 0; i < refs.length; i += 200) {
      const batch = refs.slice(i, i + 200);
      const answers = await guards.agentDirsPrunable(batch);
      batch.forEach((r, j) => { if (answers[j] === true) prunable.add(keyOf(r)); });
    }
  } catch (e) {
    logger.warn({ err: e }, 'could not ask which agent directories may be pruned; none are');
    prunable.clear();
  }

  for (const task of tasks) {
    for (const agentUserId of task.agents) {
      const ref = { taskId: task.id, agentUserId };
      if (!prunable.has(keyOf(ref))) continue;
      const went = await guards.whileHeld(checkoutDir(ref), async () => {
        const [still] = await guards.agentDirsPrunable([ref]);
        if (still !== true) return false;
        for (const dir of [checkoutDir(ref), ...await keptCheckouts(ref)]) {
          if (!holdsWork(await localWork(dir))) continue;
          logger.warn({ dir }, 'agent checkout holds unpushed work; not pruned');
          return false;
        }
        await rm(taskAgentDir(ref), { recursive: true, force: true });
        return true;
      }).catch((e) => { logger.warn({ err: e, dir: taskAgentDir(ref) }, 'agent dir prune failed'); return false; });
      if (went) removed += 1;
    }
    // An empty directory goes, unless a run of this worker is about to fill it.
    if (!guards.holdsUnder(task.dir)) await removeIfEmpty(join(task.dir, TASK_AGENTS));

    const taskTime = await mtimeOf(task.dir);
    if (taskTime && taskTime < olderThan) {
      const legacyHarness = join(task.dir, 'harness');
      if (await mtimeOf(legacyHarness)) {
        await rm(legacyHarness, { recursive: true, force: true }).then(() => { removed += 1; }, (e) => logger.warn({ err: e, dir: legacyHarness }, 'agent dir prune failed'));
      }
      const legacy = legacyCheckoutDir(task.id);
      const checkoutTime = await mtimeOf(legacy);
      // The checkout's own time too: a checkout something cloned of late is not left over.
      const gitTime = await mtimeOf(join(legacy, '.git'));
      if (checkoutTime && checkoutTime < olderThan && (!gitTime || gitTime < olderThan)) {
        if (holdsWork(await localWork(legacy))) {
          logger.warn({ dir: legacy }, 'old shared checkout holds unpushed work; not pruned');
        } else {
          await rm(legacy, { recursive: true, force: true }).then(() => { removed += 1; }, (e) => logger.warn({ err: e, dir: legacy }, 'agent dir prune failed'));
        }
      }
    }
    if (!guards.holdsUnder(task.dir)) await removeIfEmpty(task.dir);
  }
  return removed;
}
