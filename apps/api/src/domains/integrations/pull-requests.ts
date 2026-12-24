/**
 * Pull requests as records (plan 2026-12-24-001, U1, KD1, KTD1-KTD4).
 *
 * git-webhook.ts reduces each forge's delivery to a PullRequestDelivery;
 * syncPullRequest brings the row up to date and publishes what changed, in
 * one transaction. What changed is read off the row as it was, not off the
 * delivery's name: the same delivery sent again finds nothing to announce,
 * and one that arrives late changes nothing.
 *
 * Every write here holds the repository's row, so a pull request and the
 * failure of its checks, arriving at the same moment, see each other.
 *
 * Only deliveries with a valid signature may reach this module (R6).
 */
import { getDb, schema, eq, and, or, asc, desc, inArray, isNull, lt, notInArray, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { parseTaskRefs, type EventFieldValues, type EventType } from '@ordi/shared';
import { publishEvent } from '../../core/events';
import { withRunOrigin } from '../../core/request-client';

const { gitPullRequests, gitPullRequestTasks, gitFailedCommits, gitRepositories, projectRepositories, projects, tasks, agentRuns } = schema;

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];
export type PullRequestRow = typeof gitPullRequests.$inferSelect;
export type PullRequestState = 'open' | 'merged' | 'closed';

/** One delivery about a pull request, whichever forge sent it. */
export interface PullRequestDelivery {
  /**
   * What the forge says happened. It decides only what the row cannot: the
   * first delivery about a pull request ordi has not seen, and ties in time.
   */
  action: 'opened' | 'reopened' | 'updated' | 'ready_for_review' | 'converted_to_draft' | 'closed' | 'other';
  number: number;
  title: string;
  /** Read for task refs, never stored. */
  body: string;
  state: PullRequestState;
  draft: boolean;
  headRef: string;
  /** Null when the forge no longer knows it (the source branch or fork is gone). */
  headSha: string | null;
  headRepo: string | null;
  isFork: boolean;
  /** Null when the payload does not say. */
  repoPublic: boolean | null;
  baseRef: string | null;
  authorLogin: string | null;
  authorId: string | null;
  /** The forge's time of the last change. */
  updatedAt: Date | null;
}

/** The repository a delivery is about, and where its pages are. */
export interface PullRequestRepository {
  id: string;
  fullName: string;
  provider: 'github' | 'bitbucket';
  /** https://github.com, a GitHub Enterprise host, https://bitbucket.org. */
  webUrl: string;
}

/**
 * What a delivery changed. All but converted_to_draft are published as
 * events, in the delivery's own transaction: ready_for_review starts no
 * automation, but a review does start on it, and must not be lost.
 */
export type PullRequestTransition = 'opened' | 'updated' | 'merged' | 'closed' | 'ci_failed' | 'ready_for_review' | 'converted_to_draft';

export interface PullRequestSync {
  pullRequest: PullRequestRow;
  transitions: PullRequestTransition[];
}

/** Bitbucket names a commit by its first 12 characters: two names are one commit when one begins with the other. */
export function sameCommit(a: string | null, b: string | null): boolean {
  if (!a || !b || Math.min(a.length, b.length) < 7) return false;
  return a.startsWith(b) || b.startsWith(a);
}

const isCommit = (column: typeof gitPullRequests.headSha | typeof agentRuns.headSha | typeof gitFailedCommits.sha, sha: string) =>
  sql`(starts_with(${column}, ${sha}) or starts_with(${sha}, ${column}))`;

/**
 * The pull request's page, from the connection's host, the repository and
 * the number. A repository name that is not a plain `owner/name` gets none.
 */
export function pullRequestUrl(repo: Pick<PullRequestRepository, 'webUrl' | 'fullName' | 'provider'>, number: number): string {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo.fullName)) return '';
  let host: string;
  try {
    const url = new URL(repo.webUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    host = url.origin;
  } catch {
    return '';
  }
  return `${host}/${repo.fullName}/${repo.provider === 'bitbucket' ? 'pull-requests' : 'pull'}/${number}`;
}

/**
 * The delivery against the row as it was: what the row becomes, and what
 * that means. Null: the delivery is older than what the row already says.
 */
export function readDelivery(prev: PullRequestRow | null, d: PullRequestDelivery): {
  state: PullRequestState;
  headSha: string;
  headMoved: boolean;
  transitions: PullRequestTransition[];
} | null {
  const known = prev?.forgeUpdatedAt && d.updatedAt ? d.updatedAt.getTime() - prev.forgeUpdatedAt.getTime() : null;
  // GitHub's times are whole seconds. Of two deliveries of one second, an
  // opening is the earlier one, and only a delivery named for it moves the
  // head or opens a closed pull request.
  if (known !== null && (known < 0 || (known === 0 && d.action === 'opened'))) return null;
  const tie = known === 0;

  let state = d.state;
  if (prev?.state === 'merged') state = 'merged';
  else if (prev && tie && prev.state !== 'open' && state === 'open' && d.action !== 'reopened') state = prev.state as PullRequestState;

  let headSha = d.headSha ?? prev?.headSha ?? '';
  if (prev && (sameCommit(headSha, prev.headSha) || (tie && d.action !== 'updated'))) {
    headSha = headSha.length > prev.headSha.length && sameCommit(headSha, prev.headSha) ? headSha : prev.headSha;
  }
  const headMoved = !!prev && !sameCommit(headSha, prev.headSha);

  const transitions: PullRequestTransition[] = [];
  if (state !== 'open') {
    if (prev ? prev.state !== state : d.action === 'closed') transitions.push(state);
    return { state, headSha, headMoved, transitions };
  }
  const opened = prev
    ? prev.state !== 'open' || (d.action === 'opened' && !prev.openedAnnouncedAt)
    : d.action === 'opened' || d.action === 'reopened';
  if (opened) return { state, headSha, headMoved, transitions: ['opened'] };
  if (prev ? headMoved : d.action === 'updated') transitions.push('updated');
  if (prev ? prev.draft && !d.draft : d.action === 'ready_for_review') transitions.push('ready_for_review');
  else if (prev ? !prev.draft && d.draft : d.action === 'converted_to_draft') transitions.push('converted_to_draft');
  return { state, headSha, headMoved, transitions };
}

/**
 * The live projects bound to the repository, with its row held for the rest
 * of the transaction. Empty: nobody's repository, and nothing is written.
 */
async function holdRepository(tx: Tx, repositoryId: string): Promise<string[]> {
  await tx.select({ id: gitRepositories.id }).from(gitRepositories).where(eq(gitRepositories.id, repositoryId)).for('no key update');
  const rows = await tx.select({ id: projects.id }).from(projectRepositories)
    .innerJoin(projects, and(eq(projects.id, projectRepositories.projectId), isNull(projects.deletedAt)))
    .where(eq(projectRepositories.repositoryId, repositoryId)).orderBy(asc(projects.id));
  return rows.map((r) => r.id);
}

/**
 * The agent run that pushed a commit (KTD2): the one that reported it before
 * its push. When none did (a worker from before the report, or a report that
 * failed), a push by ordi's own GitHub App on the branch of a run still going
 * is that run's.
 */
async function runThatPushed(tx: Tx, projectIds: string[], d: Pick<PullRequestDelivery, 'headSha' | 'headRef' | 'isFork'>, byApp: boolean): Promise<string | null> {
  if (d.headSha && d.headSha.length >= 7) {
    const [reported] = await tx.select({ id: agentRuns.id }).from(agentRuns)
      .where(and(inArray(agentRuns.projectId, projectIds), sql`${agentRuns.headSha} is not null`, isCommit(agentRuns.headSha, d.headSha)))
      .orderBy(desc(agentRuns.createdAt)).limit(1);
    if (reported) return reported.id;
  }
  if (!byApp || d.isFork) return null;
  const [running] = await tx.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(inArray(agentRuns.projectId, projectIds), eq(agentRuns.branch, d.headRef), eq(agentRuns.status, 'running')))
    .orderBy(desc(agentRuns.createdAt)).limit(1);
  return running?.id ?? null;
}

const MAX_TASK_REFS = 50;
/** Postgres' integer: a larger number in a ref is no task's. */
const MAX_TASK_NUMBER = 2_147_483_647;

/** Bring the pull request's tasks in line with what its text names, among the repository's own projects. */
async function syncTasks(tx: Tx, pullRequestId: string, projectIds: string[], d: Pick<PullRequestDelivery, 'title' | 'body' | 'headRef'>): Promise<void> {
  const refs = [...parseTaskRefs(`${d.title}\n${d.body}`), ...parseTaskRefs(d.headRef, { anyCase: true })]
    .filter((r) => r.number <= MAX_TASK_NUMBER).slice(0, MAX_TASK_REFS);
  const named = refs.length
    ? (await tx.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(inArray(projects.id, projectIds), isNull(tasks.deletedAt), or(...refs.map((r) => and(eq(projects.key, r.key), eq(tasks.number, r.number))))))).map((t) => t.id)
    : [];
  await tx.delete(gitPullRequestTasks).where(and(
    eq(gitPullRequestTasks.pullRequestId, pullRequestId), named.length ? notInArray(gitPullRequestTasks.taskId, named) : undefined,
  ));
  if (named.length) await tx.insert(gitPullRequestTasks).values(named.map((taskId) => ({ pullRequestId, taskId }))).onConflictDoNothing();
}

/** Per project, the task an event of the pull request names: the first in its title, then in its branch, then the lowest number. */
async function taskByProject(tx: Tx | ReturnType<typeof getDb>['db'], pr: PullRequestRow): Promise<Map<string, { taskId: string; ref: string }>> {
  const rows = await tx.select({ taskId: tasks.id, projectId: tasks.projectId, number: tasks.number, key: projects.key })
    .from(gitPullRequestTasks)
    .innerJoin(tasks, and(eq(tasks.id, gitPullRequestTasks.taskId), isNull(tasks.deletedAt)))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(gitPullRequestTasks.pullRequestId, pr.id)).orderBy(asc(tasks.number));
  const order = [...parseTaskRefs(pr.title), ...parseTaskRefs(pr.headRef, { anyCase: true })].map((r) => `${r.key}-${r.number}`);
  const place = (ref: string) => { const i = order.indexOf(ref); return i < 0 ? order.length : i; };
  const linked = rows.map((r) => ({ projectId: r.projectId, taskId: r.taskId, ref: `${r.key}-${r.number}` })).sort((a, b) => place(a.ref) - place(b.ref));
  const out = new Map<string, { taskId: string; ref: string }>();
  for (const l of linked) if (!out.has(l.projectId)) out.set(l.projectId, { taskId: l.taskId, ref: l.ref });
  return out;
}

/** The tasks the pull request names, one per project: what its events and its reviews go by. */
export function pullRequestTasks(pr: PullRequestRow): Promise<Map<string, { taskId: string; ref: string }>> {
  return taskByProject(getDb().db, pr);
}

type PullRequestEvent = Exclude<PullRequestTransition, 'converted_to_draft'>;

/**
 * One event per project the repository is bound to (R5), so nobody hears of
 * a project they cannot open. They share an `occurrence`: an automation that
 * hears several starts once, on the first, so a project whose task the pull
 * request names goes first. `runId`: the agent run whose push this is (KD7).
 */
async function announce(tx: Tx, type: PullRequestEvent, pr: PullRequestRow, projectIds: string[], runId: string | null): Promise<void> {
  const linked = await taskByProject(tx, pr);
  const occurrence = ulid();
  const ordered = [...projectIds.filter((id) => linked.has(id)), ...projectIds.filter((id) => !linked.has(id))];
  for (const projectId of ordered) {
    const task = linked.get(projectId);
    const publish = () => publishEvent(tx, {
      type: `pull_request.${type}` satisfies EventType, aggregateType: 'pull_request', aggregateId: pr.id,
      payload: {
        ...({
          number: String(pr.number), projectId, repositoryId: pr.repositoryId, pullRequestId: pr.id,
          headSha: pr.headSha, url: pr.url, ref: task?.ref ?? '', taskId: task?.taskId ?? '',
        } satisfies EventFieldValues<'pull_request.opened'>),
        occurrence,
        // Not a declared field: what an automation goes by before it starts (isForkEvent), nothing its run is told.
        fork: pr.isFork,
      },
      actorId: null, actorType: 'integration', inOrder: true,
    });
    await (runId ? withRunOrigin(runId, publish) : publish());
  }
}

/** Publish the failure of the head commit's checks, once per commit. */
async function announceFailure(tx: Tx, pr: PullRequestRow, projectIds: string[]): Promise<PullRequestRow | null> {
  if (sameCommit(pr.ciFailedSha, pr.headSha)) return null;
  const [marked] = await tx.update(gitPullRequests).set({ ciFailedSha: pr.headSha }).where(eq(gitPullRequests.id, pr.id)).returning();
  await announce(tx, 'ci_failed', marked!, projectIds, marked!.headRunId);
  return marked!;
}

/**
 * Bring the pull request's row up to date with a delivery and publish what
 * changed. `byApp`: whether ordi's own GitHub App caused the delivery;
 * absent where the forge cannot tell it from a person (Bitbucket, a personal
 * token). Null when the repository belongs to no live project, or the delivery says too
 * little to make a row of.
 *
 * Opened, updated and ci_failed carry the run that pushed the head commit as
 * their origin. Merged and closed are an act on the pull request rather than
 * a push, so they never do, whoever wrote the code.
 */
export async function syncPullRequest(repo: PullRequestRepository, d: PullRequestDelivery, opts: { byApp?: boolean } = {}): Promise<PullRequestSync | null> {
  return getDb().db.transaction(async (tx) => {
    const projectIds = await holdRepository(tx, repo.id);
    if (!projectIds.length) return null;
    const [prev] = await tx.select().from(gitPullRequests)
      .where(and(eq(gitPullRequests.repositoryId, repo.id), eq(gitPullRequests.number, d.number))).for('update');
    if (!prev && !d.headSha) return null;

    const pushedByApp = !!opts.byApp && (d.action === 'opened' || d.action === 'updated');
    // Who opened it, not who pushed its head: a person may open one from an agent's branch. A fork's is never a run's, though its
    // head can be a commit of one: anybody can take a public commit, and name the branch as they like.
    const openedRun = (headRun: string | null) => (opts.byApp === false || d.isFork ? null : headRun);
    const read = readDelivery(prev ?? null, d);
    if (!read) {
      // Late, so the row stays as it is. An opening nobody was told of is news all the same.
      if (d.action !== 'opened' || prev!.openedAnnouncedAt || prev!.state !== 'open') return { pullRequest: prev!, transitions: [] };
      const pushedBy = await runThatPushed(tx, projectIds, d, pushedByApp);
      const [row] = await tx.update(gitPullRequests).set({
        openedAnnouncedAt: new Date(), openedRunId: openedRun(pushedBy),
        ...(!prev!.headRunId && sameCommit(d.headSha, prev!.headSha) ? { headRunId: pushedBy } : {}),
      }).where(eq(gitPullRequests.id, prev!.id)).returning();
      // The event names the head as it is now, so its origin is that commit's run.
      await announce(tx, 'opened', row!, projectIds, row!.headRunId);
      return { pullRequest: row!, transitions: ['opened'] };
    }

    const { state, headSha, headMoved, transitions } = read;
    const opened = transitions.includes('opened');
    // The head's run is looked up when the head is new, and once more when
    // the opening tells who pushed it. Whoever pushed since clears it.
    const headRunId = !prev || headMoved || (d.action === 'opened' && !prev.headRunId)
      ? await runThatPushed(tx, projectIds, { ...d, headSha }, pushedByApp)
      : prev.headRunId;
    const values = {
      title: d.title, url: pullRequestUrl(repo, d.number), state, draft: d.draft, headRef: d.headRef, headSha,
      headRepo: d.headRepo ?? prev?.headRepo ?? null, isFork: d.isFork, repoPublic: d.repoPublic ?? prev?.repoPublic ?? null,
      baseRef: d.baseRef ?? prev?.baseRef ?? null, authorLogin: d.authorLogin ?? prev?.authorLogin ?? null, authorId: d.authorId ?? prev?.authorId ?? null,
      headRunId, openedRunId: opened && d.action === 'opened' ? openedRun(headRunId) : prev?.openedRunId ?? null,
      openedAnnouncedAt: prev?.openedAnnouncedAt ?? (opened ? new Date() : null),
      forgeUpdatedAt: d.updatedAt ?? prev?.forgeUpdatedAt ?? null,
    };
    let [row] = prev
      ? await tx.update(gitPullRequests).set(values).where(eq(gitPullRequests.id, prev.id)).returning()
      : await tx.insert(gitPullRequests).values({ id: ulid(), repositoryId: repo.id, number: d.number, ...values }).returning();
    await syncTasks(tx, row!.id, projectIds, d);

    for (const t of transitions) {
      if (t === 'converted_to_draft') continue;
      await announce(tx, t, row!, projectIds, t === 'opened' || t === 'updated' ? row!.headRunId : null);
    }
    // The checks of this commit may have failed before ordi knew a pull
    // request with it, also one it first hears of through a mere edit.
    if (state === 'open' && (!prev || opened || transitions.includes('updated'))) {
      const [failed] = await tx.select({ sha: gitFailedCommits.sha }).from(gitFailedCommits)
        .where(and(eq(gitFailedCommits.repositoryId, repo.id), isCommit(gitFailedCommits.sha, headSha))).limit(1);
      const marked = failed ? await announceFailure(tx, row!, projectIds) : null;
      if (marked) { row = marked; transitions.push('ci_failed'); }
    }
    return { pullRequest: row!, transitions };
  });
}

export interface FailedChecks {
  /** Open pull requests whose head is the commit. */
  matched: number;
  /** Those of them announced now, not before. */
  announced: PullRequestRow[];
}

/**
 * The checks of a commit failed (R2, KTD3): remember it, and publish
 * ci_failed for each open pull request at that commit, once. Null when the
 * repository belongs to no live project.
 */
export async function recordFailedChecks(repositoryId: string, sha: string): Promise<FailedChecks | null> {
  return getDb().db.transaction(async (tx) => {
    const projectIds = await holdRepository(tx, repositoryId);
    if (!projectIds.length) return null;
    await tx.insert(gitFailedCommits).values({ repositoryId, sha }).onConflictDoNothing();
    const rows = await tx.select().from(gitPullRequests)
      .where(and(eq(gitPullRequests.repositoryId, repositoryId), eq(gitPullRequests.state, 'open'), isCommit(gitPullRequests.headSha, sha)))
      .orderBy(asc(gitPullRequests.number)).for('update');
    const announced: PullRequestRow[] = [];
    for (const row of rows) {
      const marked = await announceFailure(tx, row, projectIds);
      if (marked) announced.push(marked);
    }
    return { matched: rows.length, announced };
  });
}

/** How long a failed commit waits for a pull request. */
const FAILED_COMMIT_DAYS = 30;

/** Daily: forget failures no pull request will come for any more. */
export async function pruneFailedCommits(now = new Date()): Promise<number> {
  const gone = await getDb().db.delete(gitFailedCommits)
    .where(lt(gitFailedCommits.failedAt, new Date(now.getTime() - FAILED_COMMIT_DAYS * 86_400_000))).returning({ sha: gitFailedCommits.sha });
  return gone.length;
}
