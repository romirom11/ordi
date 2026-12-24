/**
 * Back to the author (plan 2026-12-24-001, U3, R28-R31): when a review of a
 * pull request an ordi agent wrote leaves something to fix, that agent gets
 * an ordinary run on its task, on the same branch and in the same session.
 * At most FOLLOW_UP_ROUNDS times on its own, then a person decides.
 *
 * Everything is decided with the pull request's row held, and the decision,
 * the run and the comment that asks a person are saved together. So it may be
 * asked any number of times: on the review's end and on the author's (both
 * outbox events, which are not lost), and by the minute sweep.
 *
 * sendToAuthor is the one place that takes a round. It knows nothing of
 * reviews but an id, so what a failed build found goes through it as well
 * (trigger `ci`).
 */
import { getDb, schema, eq, and, asc, count, desc, inArray, isNotNull, isNull, ne, or, sql } from '@ordi/db';
import { FOLLOW_UP_ROUNDS, textToDoc, type ReviewComparison, type ReviewFinding, type ReviewNotSentReason, type ReviewSendRefusal } from '@ordi/shared';
import type { Actor } from '../../context';
import { assertProject, effectiveProjectRole, userCanOpenProject } from '../../core/access';
import { broadcaster, publishEvent } from '../../core/events';
import { originRunId, withRunOrigin } from '../../core/request-client';
import { ApiException } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { agentAssignRefusals } from '../agents/profiles';
import type { FollowUpBrief } from '../agents/prompt';
import { ReviewRunEnded, type FollowUpStop } from '../agents/review-hooks';
import { hasLiveRepository, resolveRepository } from '../agents/repository';
import { agentActor } from '../agents/run-service';
import type { RepoBinding } from '../agents/workspace';
import { activeRunForTask, announceTaskRun, finishRun, insertTaskRun, type DbOrTx, type QueueRunInput, type RunRow } from '../agents/runs';
import { sameCommit, type PullRequestRow } from '../integrations/pull-requests';
import { addComment } from '../projects/service';
import { namesOnly, readChecks, type NamedCheck, type ReadChecks } from './checks';
import { reviewTask } from './context';
import { buildDecisionComment, decisionComment, languageOf, leavesWork, openOf } from './findings';
import { forgeOf, reading } from './forge';

const { codeReviewSettings, pullRequestReviews, pullRequestBuilds, gitPullRequests, agentRuns, agentProfiles, users, tasks, taskStatuses, taskAssignees, projects, projectMembers, apiTokens, events } = schema;

type ReviewRow = typeof pullRequestReviews.$inferSelect;

/**
 * Who wants it sent. A person asking by hand takes no round and is held to
 * less; an agent, or a run of any kind, gets what ordi would do on its own.
 */
export type Sender = { kind: 'ordi' } | { kind: 'agent' | 'person'; userId: string };

export interface Errand {
  trigger: 'review' | 'ci';
  /** The project the news belongs to: it goes to no other project's task. */
  projectId: string;
  reviewId: string | null;
  /** The failed build, for `ci`. */
  buildId?: string | null;
  /** The commit it is about, and when it was looked at. */
  headSha: string;
  since: Date;
  by: Sender;
  /** It has waited for the author's run: what that run pushed counts, whoever asked. */
  waited: boolean;
}

export type Sent =
  /** The run is in the caller's transaction: announce it once that has committed. */
  | { outcome: 'sent'; runId: string; input: QueueRunInput }
  /** The author is working; ask again when its run has ended. */
  | { outcome: 'waiting' }
  /** Both rounds are used. */
  | { outcome: 'needs_person'; author: Author }
  | { outcome: 'refused'; reason: ReviewSendRefusal };

export interface Author { agentUserId: string; taskId: string; projectId: string; requestedBy: string | null }

/** Why a review is not sent, in words: the answer to a request, and the end of a run that may not start any more. */
export const NOT_SENT_MESSAGES: Record<ReviewSendRefusal | FollowUpStop, string> = {
  not_by_agent: 'No ordi agent opened this pull request, so there is no agent to send the review to',
  not_finished: 'The review has not finished yet',
  nothing_to_fix: 'The review leaves nothing to fix',
  already_sent: 'The review has already been sent to the author',
  author_running: 'The author is working on the task, and this review is of an older commit; send it when the run has ended',
  rounds_used: `The author has had its ${FOLLOW_UP_ROUNDS} rounds on this pull request: a person decides now, and can send the review by hand`,
  closed: 'The pull request is not open',
  task_gone: 'The task the pull request was made for no longer exists',
  task_closed: 'The task is done or cancelled',
  other_project: 'The review belongs to another project than the task the pull request was made for',
  no_repository: 'The project no longer has the pull request\'s repository, or its connection does not work',
  agent_disabled: 'The agent that wrote the pull request is switched off',
  agent_not_on_project: 'The agent that wrote the pull request is no longer a member of the project',
  head_moved: 'The review is not of the pull request\'s latest commit',
  head_not_by_author: 'Somebody else pushed the latest commit: only a person can send the author back to it',
  task_reassigned: 'The task has been taken from the agent that wrote the pull request',
  newer_review: 'A newer review was sent instead',
  not_started: 'The run ended before the agent started',
  recovered: 'The checks of the pull request pass by now',
  switched_off: 'The project no longer has its failed builds looked at',
};

const refused = (reason: ReviewSendRefusal): Sent => ({ outcome: 'refused', reason });

/** The pull request, held: rounds are counted and taken one at a time (KD6). */
export async function holdPullRequest(tx: DbOrTx, id: string): Promise<PullRequestRow | null> {
  const [row] = await tx.select().from(gitPullRequests).where(eq(gitPullRequests.id, id)).for('no key update');
  return row ?? null;
}

/** The agent whose run opened the pull request, and the task it did it for. Null: a person's, a fork's, or a run without a task. */
export async function authorOf(pr: Pick<PullRequestRow, 'openedRunId' | 'isFork'>, db: DbOrTx = getDb().db): Promise<Author | null> {
  if (!pr.openedRunId || pr.isFork) return null;
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, pr.openedRunId));
  return run?.subject === 'task' && run.taskId && run.projectId ? { agentUserId: run.agentUserId, taskId: run.taskId, projectId: run.projectId, requestedBy: run.requestedBy } : null;
}

/** What keeps the author from working on the pull request, whoever asks: by the checks any run on a task has, and the pull request's own. */
async function authorBlocker(tx: DbOrTx, pr: PullRequestRow, author: Author): Promise<ReviewNotSentReason | null> {
  if (pr.state !== 'open') return 'closed';
  const [task] = await tx.select({ category: taskStatuses.category }).from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.projectId), isNull(projects.deletedAt)))
    .leftJoin(taskStatuses, eq(taskStatuses.id, tasks.statusId))
    .where(and(eq(tasks.id, author.taskId), eq(tasks.projectId, author.projectId), isNull(tasks.deletedAt)));
  if (!task) return 'task_gone';
  if (task.category === 'done' || task.category === 'canceled') return 'task_closed';
  const [agent] = await tx.select({ enabled: agentProfiles.enabled, isActive: users.isActive, member: projectMembers.userId }).from(agentProfiles)
    .innerJoin(users, eq(users.id, agentProfiles.userId))
    .leftJoin(projectMembers, and(eq(projectMembers.userId, agentProfiles.userId), eq(projectMembers.projectId, author.projectId)))
    .where(eq(agentProfiles.userId, author.agentUserId));
  if (!agent?.enabled || !agent.isActive) return 'agent_disabled';
  if (!agent.member) return 'agent_not_on_project';
  // Its own repository, not whichever the project has first.
  return await hasLiveRepository(tx, author.projectId, pr.repositoryId) ? null : 'no_repository';
}

/**
 * Whether the task was taken from the agent: it was given the task, at any
 * time, and is no longer on it. One only mentions brought in was never on it,
 * so its task has not changed hands by having somebody else on it.
 */
async function takenAway(tx: DbOrTx, author: Author): Promise<boolean> {
  const [on] = await tx.select({ userId: taskAssignees.userId }).from(taskAssignees)
    .where(and(eq(taskAssignees.taskId, author.taskId), eq(taskAssignees.userId, author.agentUserId)));
  if (on) return false;
  // A run for its assignment, or the assignment itself: one made while the agent was at work started no run.
  const [run] = await tx.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(eq(agentRuns.taskId, author.taskId), eq(agentRuns.agentUserId, author.agentUserId), eq(agentRuns.trigger, 'assigned'), isNull(agentRuns.commentId))).limit(1);
  if (run) return true;
  const [given] = await tx.select({ id: events.id }).from(events)
    .where(and(eq(events.aggregateId, author.taskId), eq(events.type, 'task.assigned'), sql`${events.payload} -> 'assigneeIds' @> ${JSON.stringify([author.agentUserId])}::jsonb`)).limit(1);
  return Boolean(given);
}

/** Whether the author of the pull request may still work on it: what waits for a run of it waits for nothing otherwise. */
export async function authorMayWork(pullRequestId: string): Promise<boolean> {
  const { db } = getDb();
  const [pr] = await db.select().from(gitPullRequests).where(eq(gitPullRequests.id, pullRequestId));
  const author = pr && await authorOf(pr, db);
  return Boolean(author && !await authorBlocker(db, pr!, author) && !await takenAway(db, author));
}

/** The author's last push is another commit, by a run that ended since: the forge's news of it may still be on its way. */
async function pushedSince(tx: DbOrTx, author: Author, errand: Pick<Errand, 'headSha' | 'since'>): Promise<boolean> {
  const [last] = await tx.select({ headSha: agentRuns.headSha, finishedAt: agentRuns.finishedAt }).from(agentRuns).where(and(
    eq(agentRuns.taskId, author.taskId), eq(agentRuns.agentUserId, author.agentUserId), isNotNull(agentRuns.headSha),
    // The commit is reported just before the push; one that failed left nothing on the forge.
    or(isNull(agentRuns.error), sql`${agentRuns.error} not like 'push failed:%'`),
  )).orderBy(desc(agentRuns.createdAt)).limit(1);
  return Boolean(last?.finishedAt && last.finishedAt > errand.since && !sameCommit(last.headSha, errand.headSha));
}

/** Rounds the pull request has used: runs no person asked for, whatever became of them. */
export async function roundsUsed(pullRequestIds: readonly string[], db: DbOrTx = getDb().db): Promise<Map<string, number>> {
  if (!pullRequestIds.length) return new Map();
  const rows = await db.select({ id: agentRuns.pullRequestId, n: count() }).from(agentRuns)
    .where(and(inArray(agentRuns.pullRequestId, [...pullRequestIds]), inArray(agentRuns.trigger, ['review', 'ci']), isNotNull(agentRuns.round)))
    .groupBy(agentRuns.pullRequestId);
  return new Map(rows.map((r) => [r.id!, r.n]));
}

/**
 * Sends the author of a pull request to fix something, or says why not. The
 * caller holds the pull request's row (`pr`, as read under that lock) and
 * decides what the answer means for the review or the failed build.
 */
export async function sendToAuthor(tx: DbOrTx, pr: PullRequestRow, errand: Errand): Promise<Sent> {
  const author = await authorOf(pr, tx);
  if (!author) return refused('not_by_agent');
  if (author.projectId !== errand.projectId) return refused('other_project');
  const blocked = await authorBlocker(tx, pr, author);
  if (blocked) return refused(blocked);

  const byHand = errand.by.kind === 'person';
  const ofHead = sameCommit(errand.headSha, pr.headSha);
  if (!byHand) {
    if (!ofHead) return refused('head_moved');
    // The author works with a shell: on its own it never starts on a commit somebody else pushed (KD6).
    const [head] = pr.headRunId ? await tx.select({ agentUserId: agentRuns.agentUserId }).from(agentRuns).where(eq(agentRuns.id, pr.headRunId)) : [];
    if (head?.agentUserId !== author.agentUserId) return refused('head_not_by_author');
    if (await takenAway(tx, author)) return refused('task_reassigned');
  }
  const active = await activeRunForTask(author.taskId, author.agentUserId, tx);
  if (active) {
    if (errand.reviewId && active.reviewId === errand.reviewId) return refused('already_sent');
    // What is about an older commit has nothing to wait for: the run at work may answer it or make it stale.
    return ofHead ? { outcome: 'waiting' } : refused('author_running');
  }
  if (!byHand || errand.waited) {
    if (!ofHead || await pushedSince(tx, author, errand)) return refused('head_moved');
  }
  const used = (await roundsUsed([pr.id], tx)).get(pr.id) ?? 0;
  if (!byHand && used >= FOLLOW_UP_ROUNDS) return { outcome: 'needs_person', author };

  const earlier = await tx.select({ id: agentRuns.id, sessionId: agentRuns.sessionId }).from(agentRuns)
    .where(and(eq(agentRuns.taskId, author.taskId), eq(agentRuns.agentUserId, author.agentUserId))).orderBy(desc(agentRuns.createdAt));
  const input: QueueRunInput = {
    agentUserId: author.agentUserId, taskId: author.taskId, projectId: author.projectId, trigger: errand.trigger,
    // Nobody's access to project secrets, whoever sent it: `sentBy` is only told (R28).
    requestedBy: null,
    parentRunId: earlier[0]?.id ?? null, sessionId: earlier.find((r) => r.sessionId)?.sessionId ?? null, branch: pr.headRef,
    // Sent by hand, it is a person's. Else its round says that nobody asked (automations/access.ts), whatever run led here.
    originRunId: byHand ? null : originRunId(),
    actorType: errand.by.kind === 'ordi' ? 'system' : errand.by.kind === 'agent' ? 'agent' : 'user',
    followUp: {
      pullRequestId: pr.id, reviewId: errand.reviewId, buildId: errand.buildId ?? null, round: byHand ? null : used + 1, startSha: byHand ? null : errand.headSha,
      sentBy: errand.by.kind === 'ordi' ? null : errand.by.userId, prUrl: pr.url || null,
    },
  };
  const runId = await insertTaskRun(tx, input);
  // Something else started the author in this very moment.
  return runId ? { outcome: 'sent', runId, input } : { outcome: 'waiting' };
}

// ── A review's findings ──

const errandOf = (r: ReviewRow, by: Sender, waited: boolean): Errand =>
  ({ trigger: 'review', projectId: r.projectId, reviewId: r.id, headSha: r.headSha, since: r.createdAt, by, waited });

/** The people on the task: its reporter and assignees who can open it, or else whoever had the agent do it. */
async function peopleOn(tx: DbOrTx, author: Author): Promise<Array<{ id: string; label: string }>> {
  const [task] = await tx.select({ reporterId: tasks.reporterId }).from(tasks).where(eq(tasks.id, author.taskId));
  const assignees = await tx.select({ userId: taskAssignees.userId }).from(taskAssignees).where(eq(taskAssignees.taskId, author.taskId));
  const among = async (ids: Array<string | null | undefined>) => {
    const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (!wanted.length) return [];
    const rows = await tx.select({ id: users.id, label: users.name }).from(users).where(and(inArray(users.id, wanted), eq(users.isActive, true), eq(users.actorType, 'user')));
    const open = await Promise.all(rows.map((u) => userCanOpenProject(u.id, author.projectId)));
    return rows.filter((_, i) => open[i]);
  };
  const people = await among([task?.reporterId, ...assignees.map((a) => a.userId)]);
  return people.length ? people : among([author.requestedBy]);
}

/**
 * One comment on the task that a person has to decide, addressed to the
 * people on it (R29): once per pull request, until one of them sends the
 * author a review by hand. An author that may not comment has them notified
 * instead. Saved with the decision, so neither is there without the other;
 * with nobody told, the next review or failed build asks again.
 */
async function askPeople(tx: DbOrTx, pr: PullRequestRow, author: Author, textIn: (language: ReturnType<typeof languageOf>) => string): Promise<void> {
  if (pr.decisionAskedAt) return;
  const about = await reviewTask(author.taskId, '');
  const text = textIn(languageOf(`${about?.title ?? ''} ${about?.description ?? ''}`));
  const mentions = await peopleOn(tx, author);
  try {
    await addComment(await agentActor(author.agentUserId), author.taskId, { body: textToDoc(text, { mentions }), mentions: mentions.map((m) => m.id) }, tx);
  } catch (e) {
    if (!(e instanceof ApiException)) throw e;
    // An agent that may only read the project cannot say it on the task.
    logger.warn({ err: e, pullRequestId: pr.id }, 'the task was not told that a person has to decide; its people are notified');
    if (!mentions.length) return;
    await publishEvent(tx, {
      type: 'task.input_requested', aggregateType: 'task', aggregateId: author.taskId,
      payload: { ref: about?.ref ?? '', taskId: author.taskId, projectId: author.projectId, pullRequestId: pr.id, addresseeIds: mentions.map((m) => m.id), question: text.split('\n')[0]! },
      actorId: author.agentUserId, actorType: 'agent',
    });
  }
  await tx.update(gitPullRequests).set({ decisionAskedAt: new Date() }).where(eq(gitPullRequests.id, pr.id));
}

async function askAboutReview(tx: DbOrTx, pr: PullRequestRow, r: ReviewRow, author: Author): Promise<void> {
  const earlier = await tx.select({ findings: pullRequestReviews.findings }).from(pullRequestReviews)
    .where(and(eq(pullRequestReviews.pullRequestId, pr.id), eq(pullRequestReviews.projectId, r.projectId), ne(pullRequestReviews.id, r.id), isNotNull(pullRequestReviews.forgeId)));
  await askPeople(tx, pr, author, (language) => decisionComment({
    number: pr.number, language, rounds: FOLLOW_UP_ROUNDS, postedUrl: r.postedUrl,
    findings: openOf(r), comparison: r.comparison as ReviewComparison | null, earlierOpen: earlier.reduce((n, e) => n + openOf(e).length, 0),
  }));
}

export const askAboutBuild = (tx: DbOrTx, pr: PullRequestRow, author: Author, checks: readonly NamedCheck[]): Promise<void> =>
  askPeople(tx, pr, author, (language) => buildDecisionComment({ number: pr.number, language, rounds: FOLLOW_UP_ROUNDS, checks }));

/** What the answer means for the review, on its row. */
async function record(tx: DbOrTx, pr: PullRequestRow, r: ReviewRow, sent: Sent, by: Sender): Promise<void> {
  const askedBy = by.kind === 'person' ? by.userId : null;
  const set = sent.outcome === 'sent' ? { followUp: 'sent', followUpReason: null, followUpRunId: sent.runId, followUpAskedBy: null }
    : sent.outcome === 'refused' ? { followUp: 'not_sent', followUpReason: sent.reason, followUpAskedBy: null }
      : sent.outcome === 'waiting' ? { followUp: 'waiting', followUpReason: null, followUpAskedBy: askedBy }
        : { followUp: 'needs_person', followUpReason: null, followUpAskedBy: null };
  await tx.update(pullRequestReviews).set(set).where(eq(pullRequestReviews.id, r.id));
  if (sent.outcome === 'needs_person') await askAboutReview(tx, pr, r, sent.author);
}

/** The runs are started once their transaction has committed; the pages that show the review refresh. */
async function announce(pr: PullRequestRow, projectId: string, reviewId: string, started: Extract<Sent, { outcome: 'sent' }> | null): Promise<void> {
  broadcaster.broadcast({
    event: 'pull_request.reviewed', data: { aggregateType: 'pull_request', aggregateId: pr.id, projectId, pullRequestId: pr.id, reviewId, number: String(pr.number) }, projectScope: [projectId],
  });
  if (started) await announceTaskRun(started.runId, started.input);
}

/** Whether a person may send the author a review: write access to the project, and the agent's assign policy (R30). */
export async function sendRefusal(actor: Actor, projectId: string, pr: PullRequestRow | null): Promise<ApiException | null> {
  const project = await assertProject(actor, projectId, 'member');
  const author = pr && await authorOf(pr);
  if (author?.projectId !== projectId) return null;
  // Not being on the project has a code of its own (agent_not_on_project); what is left is the policy.
  return (await agentAssignRefusals(actor, projectId, [author.agentUserId], effectiveProjectRole(actor, project))).find((x) => x.error.code === 'forbidden')?.error ?? null;
}

/** The same of somebody who asked a while ago, by what they are now. */
async function maySend(userId: string, projectId: string, pr: PullRequestRow): Promise<boolean> {
  const [user] = await getDb().db.select({ isActive: users.isActive }).from(users).where(eq(users.id, userId));
  if (!user?.isActive) return false;
  try {
    return !await sendRefusal(await agentActor(userId), projectId, pr);
  } catch (e) {
    if (e instanceof ApiException) return false;
    throw e;
  }
}

/**
 * Whether anything goes back to the pull request's author now: the review
 * that just ended (`reviewId`), or one that waited for the author. The newest
 * with something to fix goes, one a person asked for before the others. Safe
 * to call at any time; a review that was sent, or refused, is not taken up again.
 */
export async function considerFollowUp(pullRequestId: string, reviewId?: string): Promise<void> {
  const done = await getDb().db.transaction(async (tx) => {
    const pr = await holdPullRequest(tx, pullRequestId);
    // A pull request somebody else wrote: nothing of this applies, and nothing is written.
    if (!pr?.openedRunId) return null;
    const rows = await tx.select().from(pullRequestReviews).where(and(
      eq(pullRequestReviews.pullRequestId, pr.id), eq(pullRequestReviews.status, 'done'),
      or(eq(pullRequestReviews.followUp, 'waiting'), reviewId ? and(eq(pullRequestReviews.id, reviewId), isNull(pullRequestReviews.followUp)) : undefined),
    )).orderBy(sql`${pullRequestReviews.followUpAskedBy} is null`, desc(pullRequestReviews.createdAt));
    let settled: { review: ReviewRow; sent: Sent } | null = null;
    let changed: ReviewRow | null = null;
    for (const r of rows) {
      if (!leavesWork(r)) {
        // Waited for, and found fixed by a later review.
        if (r.followUp) {
          await tx.update(pullRequestReviews).set({ followUp: null, followUpAskedBy: null }).where(eq(pullRequestReviews.id, r.id));
          changed = r;
        }
        continue;
      }
      // Somebody who may no longer send it since they asked: what is left is what ordi would do on its own.
      const by: Sender = r.followUpAskedBy && await maySend(r.followUpAskedBy, r.projectId, pr) ? { kind: 'person', userId: r.followUpAskedBy } : { kind: 'ordi' };
      const sent: Sent = settled ? refused('newer_review') : await withRunOrigin(r.runId!, () => sendToAuthor(tx, pr, errandOf(r, by, r.followUp === 'waiting')));
      if (sent.outcome === 'refused' && sent.reason === 'not_by_agent') continue;
      if (sent.outcome === 'waiting' && r.followUp === 'waiting') { settled = { review: r, sent }; continue; }
      // What the review causes is its run's doing: the comment starts no automation (R44 of plan 2026-11-28-001).
      await withRunOrigin(r.runId!, () => record(tx, pr, r, sent, by));
      changed = r;
      if (sent.outcome !== 'refused') settled = { review: r, sent };
    }
    return changed ? { pr, review: settled?.review ?? changed, sent: settled?.sent ?? null } : null;
  });
  if (!done) return;
  const { pr, review, sent } = done;
  await withRunOrigin(review.runId!, () => announce(pr, review.projectId, review.id, sent?.outcome === 'sent' ? sent : null));
}

/** A run of an agent on a task has ended: reviews of its pull requests that waited for it. */
export async function considerWaiting(taskId?: string, agentUserId?: string): Promise<number> {
  const rows = await getDb().db.selectDistinct({ id: pullRequestReviews.pullRequestId }).from(pullRequestReviews)
    .innerJoin(gitPullRequests, eq(gitPullRequests.id, pullRequestReviews.pullRequestId))
    .innerJoin(agentRuns, eq(agentRuns.id, gitPullRequests.openedRunId))
    .where(and(eq(pullRequestReviews.followUp, 'waiting'),
      taskId ? eq(agentRuns.taskId, taskId) : undefined, agentUserId ? eq(agentRuns.agentUserId, agentUserId) : undefined))
    .limit(200);
  for (const { id } of rows) {
    if (taskId) await considerFollowUp(id);
    else await considerFollowUp(id).catch((e) => logger.warn({ err: e, pullRequestId: id }, 'a waiting review was not taken up'));
  }
  return rows.length;
}

/**
 * A review sent on request (R30). For a person it goes out at any time, waits
 * for the author when it is about the head commit, and clears the way for the
 * next "a person has to decide". For an agent or a run it is ordi's own send,
 * once per review, made now.
 */
export async function sendOnRequest(reviewId: string, by: Exclude<Sender, { kind: 'ordi' }>): Promise<Sent> {
  const [known] = await getDb().db.select({ pullRequestId: pullRequestReviews.pullRequestId }).from(pullRequestReviews).where(eq(pullRequestReviews.id, reviewId));
  const { pr, review, sent } = await getDb().db.transaction(async (tx) => {
    const pr = known ? await holdPullRequest(tx, known.pullRequestId) : null;
    const [review] = pr ? await tx.select().from(pullRequestReviews).where(eq(pullRequestReviews.id, reviewId)) : [];
    if (!pr || !review) return { pr: null, review: null, sent: refused('closed') };
    const answer = (sent: Sent) => ({ pr, review, sent });
    if (review.status === 'queued' || review.status === 'running') return answer(refused('not_finished'));
    if (!await authorOf(pr, tx)) return answer(refused('not_by_agent'));
    if (review.status !== 'done' || !leavesWork(review)) return answer(refused('nothing_to_fix'));
    if (by.kind === 'agent') {
      if (review.followUp === 'sent') return answer(refused('already_sent'));
      if (review.followUp === 'needs_person') return answer(refused('rounds_used'));
      if (review.followUp === 'waiting') return answer({ outcome: 'waiting' });
    }
    const sent = await sendToAuthor(tx, pr, errandOf(review, by, false));
    // Asked and refused: the asker is told, and the review stays as it was.
    if (sent.outcome === 'refused') return answer(sent);
    await record(tx, pr, review, sent, by);
    if (by.kind === 'person') await tx.update(gitPullRequests).set({ decisionAskedAt: null }).where(eq(gitPullRequests.id, pr.id));
    return answer(sent);
  });
  if (pr && review && sent.outcome !== 'refused') await announce(pr, review.projectId, review.id, sent.outcome === 'sent' ? sent : null);
  return sent.outcome === 'needs_person' ? refused('rounds_used') : sent;
}

// ── When the run's turn comes ──

/**
 * Whether the run may still do what it was queued for, decided again with the
 * pull request held: it may have waited for hours. `found` is the commit the
 * worker has checked out; until it has one, the last the forge told of.
 */
async function decideAgain(tx: DbOrTx, run: RunRow, found: string | null): Promise<{ reason: FollowUpStop | null; pr: PullRequestRow | null; review: ReviewRow | null }> {
  const pr = await holdPullRequest(tx, run.pullRequestId!);
  const author = pr && await authorOf(pr, tx);
  const [review] = run.reviewId ? await tx.select().from(pullRequestReviews).where(eq(pullRequestReviews.id, run.reviewId)) : [];
  const answer = (reason: FollowUpStop | null) => ({ reason, pr, review: review ?? null });
  if (!pr || !author) return answer('no_repository');
  const blocked = await authorBlocker(tx, pr, author);
  if (blocked) return answer(blocked);
  if (run.startSha) {
    // Its own unfinished push, when it was parked on the way, is not somebody else's.
    const head = found ?? pr.headSha;
    if (!sameCommit(head, run.startSha) && !(run.headSha && sameCommit(head, run.headSha))) return answer('head_moved');
    if (await takenAway(tx, author)) return answer('task_reassigned');
  }
  if (run.reviewId && !(review && leavesWork(review))) return answer('nothing_to_fix');
  // Work that has begun goes on.
  if (run.buildId && !await agentWorked(tx, run.id)) {
    const [settings] = await tx.select({ ciEnabled: codeReviewSettings.ciEnabled }).from(codeReviewSettings).where(eq(codeReviewSettings.projectId, author.projectId));
    if (!settings?.ciEnabled) return answer('switched_off');
  }
  return answer(null);
}

/** decideAgain, where a no ends the run: the caller finishes it, which settles the rest (endFollowUp). */
async function standsOrEnds(run: RunRow, found: string | null): Promise<{ pr: PullRequestRow; review: ReviewRow | null }> {
  const { reason, pr, review } = await getDb().db.transaction((tx) => decideAgain(tx, run, found));
  if (reason) throw stopped(reason);
  return { pr: pr!, review };
}

const stopped = (reason: FollowUpStop) => new ReviewRunEnded('cancelled', NOT_SENT_MESSAGES[reason], reason);

/**
 * The one place where the end of a follow-up is settled, however it came: the
 * agent's report, a failure on the way, a cancel, the sweep. A run whose agent
 * never started did nothing, so its round is there for the next review, and
 * its own review says why it was not sent; it is not taken up again by itself.
 * A person who cancelled the run meant that review, and its round stays used.
 * A failed build is settled by the same rules, with one more (buildNotStarted).
 */
export async function endFollowUp(run: RunRow, end: { stop?: FollowUpStop; byPerson?: boolean }, close: (tx: DbOrTx) => Promise<void>): Promise<void> {
  const changed = await getDb().db.transaction(async (tx) => {
    // The pull request first, as everywhere.
    const pr = await holdPullRequest(tx, run.pullRequestId!);
    await close(tx);
    const unstarted = !end.byPerson && !await agentWorked(tx, run.id);
    if (unstarted) await tx.update(agentRuns).set({ round: null }).where(eq(agentRuns.id, run.id));
    if (!pr || !(end.stop || unstarted)) return null;
    const author = await authorOf(pr, tx);
    const reason = end.stop ?? (author && await authorBlocker(tx, pr, author)) ?? 'not_started';
    if (run.buildId) {
      const [build] = await tx.update(pullRequestBuilds).set(unstarted ? buildNotStarted(reason) : { followUp: 'not_sent', followUpReason: reason })
        .where(and(eq(pullRequestBuilds.id, run.buildId), eq(pullRequestBuilds.followUpRunId, run.id))).returning();
      return build ? { pr, build } : null;
    }
    if (!run.reviewId) return null;
    const [review] = await tx.update(pullRequestReviews)
      .set(reason === 'nothing_to_fix' ? { followUp: null, followUpReason: null, followUpRunId: null } : { followUp: 'not_sent', followUpReason: reason })
      .where(and(eq(pullRequestReviews.id, run.reviewId), eq(pullRequestReviews.followUpRunId, run.id))).returning();
    return review ? { pr, review } : null;
  });
  if (changed?.review) await announce(changed.pr, changed.review.projectId, changed.review.id, null);
  if (changed?.build) announceBuild(changed.pr, changed.build);
}

/** Whether the run's agent has started: also in an earlier attempt, before it was parked. A token is made then, and only then. */
async function agentWorked(tx: DbOrTx, runId: string): Promise<boolean> {
  return (await tx.select({ id: apiTokens.id }).from(apiTokens).where(eq(apiTokens.runId, runId)).limit(1)).length > 0;
}

/**
 * A failed build whose author never started on it. When its commit no longer
 * counts, or the project wants none looked at, that is the end of it. Otherwise it is due again at once, and with
 * `not_sent` on it goes to the project's agent, never back to the author
 * (builds.ts).
 */
function buildNotStarted(reason: FollowUpStop): Partial<typeof pullRequestBuilds.$inferInsert> {
  return reason === 'closed' || reason === 'head_moved' || reason === 'recovered' || reason === 'switched_off'
    ? { status: 'skipped', reason, followUp: null, followUpReason: null, followUpRunId: null, finishedAt: new Date() }
    : { status: 'waiting', dueAt: new Date(), attempts: 0, followUp: 'not_sent', followUpReason: reason, followUpRunId: null, finishedAt: null };
}

function announceBuild(pr: PullRequestRow, build: typeof pullRequestBuilds.$inferSelect): void {
  broadcaster.broadcast({
    event: 'pull_request.build_read', projectScope: [build.projectId],
    data: { aggregateType: 'pull_request', aggregateId: pr.id, projectId: build.projectId, pullRequestId: pr.id, buildId: build.id, number: String(pr.number) },
  });
}

/**
 * Every minute: follow-ups that wait for a worker or for the provider and may
 * not start any more. No worker claims a run of an agent that was switched
 * off or of a task that was deleted, so nobody else would end them.
 */
export async function sweepFollowUps(): Promise<number> {
  const rows = await getDb().db.select().from(agentRuns)
    .where(and(inArray(agentRuns.trigger, ['review', 'ci']), inArray(agentRuns.status, ['queued', 'waiting_quota']))).orderBy(asc(agentRuns.createdAt)).limit(200);
  let ended = 0;
  for (const run of rows) {
    try {
      const { reason } = await getDb().db.transaction((tx) => decideAgain(tx, run, null));
      if (!reason) continue;
      await withRunOrigin(run.id, () => finishRun(run.id, { status: 'cancelled', error: NOT_SENT_MESSAGES[reason], stop: reason }));
      ended += 1;
    } catch (e) {
      logger.warn({ err: e, runId: run.id }, 'a follow-up that cannot start was not ended');
    }
  }
  return ended;
}

/** Where the author works: the pull request's own repository and branch. Throws ReviewRunEnded when it may not. */
export async function prepareFollowUp(run: RunRow): Promise<{ repo: RepoBinding; branch: string }> {
  const { pr } = await standsOrEnds(run, null);
  const repo = await resolveRepository(run.projectId!, pr.repositoryId);
  if (!repo) throw stopped('no_repository');
  return { repo, branch: pr.headRef };
}

/** What the author is given of the review, or of the failed build, as it stands now. Throws ReviewRunEnded. */
export async function startFollowUp(run: RunRow, headSha: string): Promise<FollowUpBrief | null> {
  const { pr, review } = await standsOrEnds(run, headSha);
  if (run.buildId) return failedBuild(run, pr);
  if (!review) return null;
  const [reviewer] = review.agentUserId ? await getDb().db.select({ name: users.name }).from(users).where(eq(users.id, review.agentUserId)) : [];
  const comparison = review.comparison as ReviewComparison | null;
  return {
    pullRequest: { number: pr.number, url: pr.url }, commit: review.headSha, moved: !sameCommit(review.headSha, headSha), reviewer: reviewer?.name ?? null,
    findings: openOf(review) satisfies ReviewFinding[], comparison: comparison?.status === 'done' ? comparison : null, round: run.round,
  };
}

/**
 * The failing checks and their logs, read now: the author may start hours
 * after it was sent. It has a checkout and a shell, so when the forge gives
 * nothing more, the names are enough to start from.
 */
async function failedBuild(run: RunRow, pr: PullRequestRow): Promise<FollowUpBrief> {
  const [build] = await getDb().db.select().from(pullRequestBuilds).where(eq(pullRequestBuilds.id, run.buildId!));
  // The commit that failed, also when a run that was parked has pushed since.
  const commit = build?.headSha ?? run.startSha!;
  const known = (build?.checks as NamedCheck[] | undefined) ?? [];
  let read: Pick<ReadChecks, 'checks' | 'alsoFailing'> = { checks: namesOnly(known), alsoFailing: known.slice(namesOnly(known).length).map((c) => c.name) };
  try {
    const forge = await forgeOf(pr.repositoryId);
    if (forge) {
      const failed = await reading(() => forge.failedChecks(commit));
      if (!failed.length && !await agentWorked(getDb().db, run.id)) throw stopped('recovered');
      if (failed.length) read = await readChecks(forge, commit, failed);
    }
  } catch (e) {
    if (e instanceof ReviewRunEnded) throw e;
    logger.warn({ err: e, runId: run.id }, 'the author starts without the logs of the failed build');
  }
  return { build: true, pullRequest: { number: pr.number, url: pr.url }, commit, checks: read.checks, alsoFailing: read.alsoFailing, round: run.round };
}

/** Whose request it is, for the count: a person's own, or that of an agent or a run working for somebody (R30). */
export async function senderOf(actor: Actor, runId: string | null): Promise<Exclude<Sender, { kind: 'ordi' }>> {
  if (actor.actorType === 'agent') return { kind: 'agent', userId: actor.userId };
  const [run] = runId ? await getDb().db.select({ subject: agentRuns.subject }).from(agentRuns).where(eq(agentRuns.id, runId)) : [];
  // The assistant does what its person just asked in the conversation; an automation's run has nobody asking.
  return { kind: run && run.subject !== 'conversation' ? 'agent' : 'person', userId: actor.userId };
}
