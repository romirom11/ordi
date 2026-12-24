/**
 * Agents that review pull requests (plan 2026-12-24-001, U2): when a review
 * starts, what its run is given, and what becomes of its answer.
 *
 * A review is a row that moves queued → running → done | failed, or starts
 * and ends as skipped. Every step can be taken up again: a pull request is
 * considered on its outbox events, which are not lost, and an active review
 * whose run has ended is settled by whoever comes first – the end of the
 * run, or the minute sweep after a restart. settleReview reads off the row
 * what is left to do: post it (once, by its marker), compare it with the
 * task, tell the task, close it.
 */
import { getDb, schema, eq, and, asc, desc, inArray, isNotNull, isNull, lt, ne, or, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  AGENT_RUN_ACTIVE_STATUSES, buildReviewBrief, buildReviewRules, parseReviewReport, reviewReportSchema, textToDoc,
  type DiffFile, type ReviewBriefInput, type ReviewComparison, type ReviewFinding, type ReviewPass, type ReviewReason, type ReviewStatus,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { userCanOpenProject } from '../../core/access';
import { publishEvent } from '../../core/events';
import { outsideRunOrigin, withRunOrigin } from '../../core/request-client';
import { logger } from '../../lib/logger';
import { ReviewRunEnded, type PreparedReview } from '../agents/review-hooks';
import type { RunReport } from '../agents/run-backend';
import { stripNul } from '../agents/run-events';
import { agentActor } from '../agents/run-service';
import { announceQueuedRun, finishRun, insertReviewRun, type DbOrTx, type RunRow } from '../agents/runs';
import { pullRequestTasks, sameCommit, syncPullRequest, type PullRequestRow } from '../integrations/pull-requests';
import { addComment } from '../projects/service';
import { agentBlocker, fitsBudget, isBound, monthSpend, pickProject, projectsOfRepository, type SettingsRow } from './admission';
import { reviewPages, reviewTask } from './context';
import { differs, inlineComments, languageOf, newFindings, placeFindings, reviewBody, taskComment, withoutSecrets, withoutValues } from './findings';
import { considerWaiting, sweepFollowUps } from './follow-ups';
import { ForgeError, forgeError, forgeOf, type Forge, type ForgePullRequest } from './forge';

const { codeReviewSettings, pullRequestReviews, gitPullRequests, agentRuns, agentProfiles, users } = schema;

export type ReviewRow = typeof pullRequestReviews.$inferSelect;

const ACTIVE = ['queued', 'running'] as const;
const isActive = (r: Pick<ReviewRow, 'status'>) => (ACTIVE as readonly string[]).includes(r.status);
const runIsActive = (r: Pick<RunRow, 'status'>) => (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(r.status);

/** What the pull request was when its run was prepared (pull_request_reviews.snapshot). */
interface Snapshot {
  title: string;
  description: string;
  author: string | null;
  headRef: string;
  baseRef: string | null;
  isFork: boolean;
  draft: boolean;
  files: DiffFile[];
  filesOmitted: number;
  /** The task it names in the reviewing project. */
  task: { taskId: string; ref: string } | null;
}

export async function loadPullRequest(id: string): Promise<PullRequestRow | null> {
  const [row] = await getDb().db.select().from(gitPullRequests).where(eq(gitPullRequests.id, id));
  return row ?? null;
}
export async function loadReview(id: string): Promise<ReviewRow | null> {
  const [row] = await getDb().db.select().from(pullRequestReviews).where(eq(pullRequestReviews.id, id));
  return row ?? null;
}
async function loadRunRow(id: string | null): Promise<RunRow | null> {
  if (!id) return null;
  const [row] = await getDb().db.select().from(agentRuns).where(eq(agentRuns.id, id));
  return row ?? null;
}

// ── The forge's word ──

const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Between attempts of a call that only reads. */
let retryDelays = [1_000, 4_000];
/** Test seam: no waiting between attempts. */
export function setForgeRetryDelays(ms: number[] | null): void { retryDelays = ms ?? [1_000, 4_000]; }

/** A read of the forge, tried again when it did not answer. Never for a call that posts. */
async function reading<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (e) {
      const failure = forgeError(e);
      if (!failure.retryable || attempt >= retryDelays.length) throw failure;
      await pause(retryDelays[attempt]!);
    }
  }
}

export interface Refreshed { pr: PullRequestRow; forge: Forge; now: ForgePullRequest; head: string }

/**
 * The pull request as the forge has it, and ordi's record brought up to it.
 * `patient`: tries again when the forge does not answer, for a caller that
 * holds up nobody else.
 */
export async function refreshPullRequest(repositoryId: string, number: number, opts: { patient?: boolean } = {}): Promise<Refreshed> {
  const forge = await forgeOf(repositoryId);
  if (!forge) throw new ForgeError('The repository\'s connection cannot be used', 403, false);
  const now = await (opts.patient ? reading(() => forge.pullRequest(number)) : forge.pullRequest(number).catch((e) => { throw forgeError(e); }));
  // What is new there is somebody's push or edit, not the doing of the run that happened to look.
  const synced = await outsideRunOrigin(() => syncPullRequest(forge.repository, now.delivery));
  if (!synced) throw new ForgeError('The repository belongs to no project', 404, false);
  // The record may keep an older head when two changes share a second; the forge's word goes.
  return { pr: synced.pullRequest, forge, now, head: now.delivery.headSha ?? synced.pullRequest.headSha };
}

// ── Queueing ──

export type Queued = { outcome: 'queued'; reviewId: string; runId: string } | { outcome: 'skipped'; reviewId: string; reason: ReviewReason } | { outcome: 'active' };

interface Asked {
  pr: PullRequestRow;
  projectId: string;
  headSha: string;
  trigger: 'auto' | 'manual';
  requestedBy: string | null;
}

/** Reasons that say nothing about the commit: once they pass, it is reviewed after all. */
const PASSING: readonly ReviewReason[] = ['closed', 'draft'];

/** R11: whether the commit has had its automatic review, or the pull request has one going. */
async function settledFor(pullRequestId: string, headSha: string): Promise<boolean> {
  const rows = await getDb().db.select({ headSha: pullRequestReviews.headSha, status: pullRequestReviews.status, reason: pullRequestReviews.reason })
    .from(pullRequestReviews).where(eq(pullRequestReviews.pullRequestId, pullRequestId));
  return rows.some((r) => isActive(r) || (sameCommit(r.headSha, headSha) && !(r.status === 'skipped' && PASSING.includes(r.reason as ReviewReason))));
}

/** What keeps this change from being reviewed, whoever asks. */
function changeBlocker(provider: Forge['provider'], now: ForgePullRequest, settings: Pick<SettingsRow, 'maxChangedLines'>): ReviewReason | null {
  // A fork on Bitbucket is another repository, which the connection's token need not reach.
  if (provider === 'bitbucket' && now.delivery.isFork) return 'fork_unsupported';
  return now.additions + now.deletions > settings.maxChangedLines ? 'too_large' : null;
}

/** The end of a review as news of its project: its pages refresh, and the pull request is considered again. */
async function publishReviewed(tx: DbOrTx, r: ReviewRow, number: number): Promise<void> {
  await publishEvent(tx, {
    type: 'pull_request.reviewed', aggregateType: 'pull_request', aggregateId: r.pullRequestId,
    payload: { projectId: r.projectId, pullRequestId: r.pullRequestId, reviewId: r.id, number: String(number), status: r.status, reason: r.reason },
    actorId: r.agentUserId, actorType: r.agentUserId ? 'agent' : 'system',
  });
}

/** A review that does not run (R13): one row per commit and reason, however often it comes up. */
async function recordSkip(asked: Asked, agentUserId: string | null, reason: ReviewReason): Promise<Queued> {
  return getDb().db.transaction(async (tx) => {
    // The pull request's row orders two of the same refusal.
    await tx.select({ id: gitPullRequests.id }).from(gitPullRequests).where(eq(gitPullRequests.id, asked.pr.id)).for('no key update');
    const now = new Date();
    const values = { trigger: asked.trigger, requestedBy: asked.requestedBy, agentUserId, createdAt: now, finishedAt: now };
    const [again] = await tx.update(pullRequestReviews).set(values).where(and(
      eq(pullRequestReviews.pullRequestId, asked.pr.id), eq(pullRequestReviews.projectId, asked.projectId), eq(pullRequestReviews.headSha, asked.headSha),
      eq(pullRequestReviews.status, 'skipped'), eq(pullRequestReviews.reason, reason), isNull(pullRequestReviews.runId),
    )).returning();
    const row = again ?? (await tx.insert(pullRequestReviews).values({
      id: ulid(), pullRequestId: asked.pr.id, projectId: asked.projectId, headSha: asked.headSha, status: 'skipped', reason, ...values,
    }).returning())[0]!;
    await publishReviewed(tx, row, asked.pr.number);
    return { outcome: 'skipped', reviewId: row.id, reason };
  });
}

/** Queue the review and its run, or record why not. The month is counted with the project's settings held (R38). */
export async function queueReview(asked: Asked, change: ReviewReason | null): Promise<Queued> {
  let refused: ReviewReason | null = change;
  let agentUserId: string | null = null;
  try {
    const queued = await getDb().db.transaction(async (tx) => {
      const [settings] = await tx.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, asked.projectId)).for('update');
      agentUserId = settings?.agentUserId ?? null;
      refused = await agentBlocker(tx, asked.projectId, agentUserId) ?? change;
      if (refused) return null;
      if (!fitsBudget(settings!, await monthSpend(tx, asked.projectId))) { refused = 'budget'; return null; }
      const reviewId = ulid();
      await tx.insert(pullRequestReviews).values({
        id: reviewId, pullRequestId: asked.pr.id, projectId: asked.projectId, headSha: asked.headSha, trigger: asked.trigger,
        requestedBy: asked.requestedBy, agentUserId, status: 'queued',
      });
      const runId = await insertReviewRun(tx, {
        agentUserId: agentUserId!, projectId: asked.projectId, pullRequestId: asked.pr.id, reviewId,
        trigger: asked.trigger === 'manual' ? 'manual' : 'event', requestedBy: asked.requestedBy, maxBudgetUsd: settings!.maxRunUsd,
      });
      await tx.update(pullRequestReviews).set({ runId }).where(eq(pullRequestReviews.id, reviewId));
      return { reviewId, runId };
    });
    if (queued) {
      await announceQueuedRun(queued.runId, asked.trigger);
      return { outcome: 'queued', ...queued };
    }
  } catch (e) {
    // One active review per pull request (R10): this commit is taken by it, or by the next.
    if ((e as { code?: string }).code === '23505') return { outcome: 'active' };
    throw e;
  }
  return recordSkip(asked, agentUserId, refused!);
}

/**
 * Whether the pull request, as it is now, should be reviewed on its own
 * (R10, R11), and if so, queue it. Safe to call for every event about it, in
 * any number and order. `projectId`: the project the event is addressed to;
 * the others of a shared repository have their own copy of it.
 *
 * Throws when the forge does not answer: the outbox then tries again.
 */
export async function considerPullRequest(pullRequestId: string, projectId?: string): Promise<Queued | null> {
  const pr = await loadPullRequest(pullRequestId);
  if (!pr || pr.state !== 'open' || pr.draft) return null;
  const reviewing = await pickProject(pr, (await projectsOfRepository(pr.repositoryId)).filter((p) => p.settings?.reviewEnabled));
  if (!reviewing || (projectId && reviewing.projectId !== projectId)) return null;
  if (await settledFor(pr.id, pr.headSha)) return null;
  const asked: Asked = { pr, projectId: reviewing.projectId, headSha: pr.headSha, trigger: 'auto', requestedBy: null };
  let fresh: Refreshed;
  try {
    fresh = await refreshPullRequest(pr.repositoryId, pr.number);
  } catch (e) {
    if (forgeError(e).refused) return recordSkip(asked, reviewing.settings!.agentUserId, 'forge_refused');
    throw e;
  }
  const { now, head } = fresh;
  if (now.delivery.state !== 'open' || now.delivery.draft || await settledFor(pr.id, head)) return null;
  return queueReview({ ...asked, pr: fresh.pr, headSha: head }, changeBlocker(fresh.forge.provider, now, reviewing.settings!));
}

// ── The run ──

/** Which of the review's runs this is. */
const passOf = (r: ReviewRow, run: Pick<RunRow, 'id'>): ReviewPass => (r.taskRunId === run.id ? 'task' : r.context === 'full' ? 'full' : 'code');

async function endReview(r: ReviewRow, end: { status: Exclude<ReviewStatus, 'queued' | 'running'>; reason?: ReviewReason | null }): Promise<boolean> {
  return getDb().db.transaction(async (tx) => {
    const [row] = await tx.update(pullRequestReviews).set({
      status: end.status, ...(end.reason !== undefined ? { reason: end.reason } : {}), snapshot: null, finishedAt: new Date(),
    }).where(and(eq(pullRequestReviews.id, r.id), inArray(pullRequestReviews.status, [...ACTIVE]))).returning();
    if (!row) return false;
    const [pr] = await tx.select({ number: gitPullRequests.number }).from(gitPullRequests).where(eq(gitPullRequests.id, row.pullRequestId));
    await publishReviewed(tx, row, pr?.number ?? 0);
    return true;
  });
}

function comparisonWithout(task: { taskId: string; ref: string }, status: 'skipped' | 'failed', reason: ReviewReason): ReviewComparison {
  return { status, reason, taskId: task.taskId, ref: task.ref, summary: '', missing: [], notAskedFor: [], unclear: [] };
}

/**
 * What the review's run reads: the head as it is now, not as it was when
 * the run was queued (R10), checked once more against the limits.
 */
export async function prepareReview(run: RunRow): Promise<PreparedReview> {
  const r = run.reviewId ? await loadReview(run.reviewId) : null;
  if (!r || !isActive(r)) throw new ReviewRunEnded('cancelled', 'The review is over');
  const pass = passOf(r, run);
  if (pass === 'task' ? r.comparison !== null : r.findings !== null) throw new ReviewRunEnded('succeeded', 'The run has already reported');
  const [settings] = await getDb().db.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, r.projectId));
  const snapshot = r.snapshot as Snapshot | null;
  /** Over before it began: the review says why; a second pass leaves the first as it is. */
  const refuse = async (reason: ReviewReason): Promise<never> => {
    if (pass === 'task') {
      await getDb().db.update(pullRequestReviews).set({ comparison: comparisonWithout(snapshot!.task!, 'skipped', reason) }).where(eq(pullRequestReviews.id, r.id));
    } else {
      await endReview(r, { status: 'skipped', reason });
    }
    throw new ReviewRunEnded('cancelled', `No review: ${reason}`);
  };
  const blocked = await agentBlocker(getDb().db, r.projectId, run.agentUserId);
  if (blocked) return refuse(blocked);
  const [pr] = await getDb().db.select().from(gitPullRequests).where(eq(gitPullRequests.id, r.pullRequestId));
  if (!pr) return refuse('closed');
  // Taken from the project meanwhile: that another project still has the repository gives this one nothing of it.
  if (!await isBound(r.projectId, pr.repositoryId)) return refuse('no_repository');

  try {
    if (pass === 'task') {
      // The second pass reads what the first one read.
      const forge = await forgeOf(pr.repositoryId);
      if (!forge) return await refuse('forge_refused');
      return { repo: await reading(() => forge.readBinding()), checkout: { sha: r.headSha, refs: forge.checkoutRefs({ number: pr.number, headRef: snapshot!.headRef }) } };
    }
    for (let attempt = 0; ; attempt += 1) {
      const { forge, now, head, pr: current } = await refreshPullRequest(pr.repositoryId, pr.number, { patient: true });
      if (now.delivery.state !== 'open') return await refuse('closed');
      if (now.delivery.draft && r.trigger === 'auto') return await refuse('draft');
      const over = changeBlocker(forge.provider, now, settings!);
      if (over) return await refuse(over);
      const listed = await reading(() => forge.files(pr.number));
      // Pushed while the files were being listed: they are of the next commit.
      if (listed.headSha && !sameCommit(listed.headSha, head) && attempt < 2) continue;
      const task = (await pullRequestTasks(current)).get(r.projectId) ?? null;
      const d = now.delivery;
      const taken: Snapshot = {
        title: d.title, description: d.body, author: d.authorLogin, headRef: d.headRef, baseRef: d.baseRef, isFork: d.isFork, draft: d.draft,
        files: listed.files, filesOmitted: Math.max(0, now.changedFiles - listed.files.length), task,
      };
      const [taking] = await getDb().db.update(pullRequestReviews).set({
        // Private only when the forge says so (R25).
        status: 'running', headSha: head, context: d.repoPublic === false ? 'full' : 'code', snapshot: withoutNul(taken),
      }).where(and(eq(pullRequestReviews.id, r.id), inArray(pullRequestReviews.status, [...ACTIVE]))).returning();
      if (!taking) throw new ReviewRunEnded('cancelled', 'The review is over');
      return { repo: await reading(() => forge.readBinding()), checkout: { sha: head, refs: forge.checkoutRefs({ number: pr.number, headRef: d.headRef }) } };
    }
  } catch (e) {
    if (e instanceof ReviewRunEnded) throw e;
    if (forgeError(e).refused) return refuse('forge_refused');
    throw e;
  }
}

/** Postgres stores no NUL in jsonb; a diff can hold one, and can hold the six characters "\u0000" as well, which stay. */
const withoutNul = <T>(value: T): T => stripNul(value) as T;

/**
 * Findings of the pull request's earlier reviews still open. Only what was
 * posted: a finding nobody could see on the pull request is news when it is
 * found again, and a public pass must not hear of it (R23).
 */
async function openFindings(pullRequestId: string, except: string): Promise<ReviewFinding[]> {
  const rows = await getDb().db.select({ findings: pullRequestReviews.findings }).from(pullRequestReviews)
    .where(and(eq(pullRequestReviews.pullRequestId, pullRequestId), ne(pullRequestReviews.id, except), isNotNull(pullRequestReviews.forgeId)))
    .orderBy(asc(pullRequestReviews.createdAt));
  return rows.flatMap((r) => (r.findings as ReviewFinding[] | null) ?? []).filter((f) => !f.resolvedAt);
}

/** The rules, the brief and the answer's shape for one run of a review. */
export async function startReview(run: RunRow, blockId: string): Promise<{ prompt: string; systemAppend: string; reportSchema: Record<string, unknown> }> {
  const r = (await loadReview(run.reviewId!))!;
  const pr = (await loadPullRequest(r.pullRequestId))!;
  const s = r.snapshot as Snapshot;
  const pass = passOf(r, run);
  const forge = await forgeOf(pr.repositoryId);
  const code = {
    blockId, files: s.files, filesOmitted: s.filesOmitted,
    pullRequest: {
      number: pr.number, repository: forge?.repository.fullName ?? '', title: s.title, description: s.description, author: s.author,
      headSha: r.headSha, headRef: s.headRef, baseRef: s.baseRef, isFork: s.isFork, draft: s.draft,
    },
  };
  let input: ReviewBriefInput;
  if (pass === 'code') {
    // Nothing of the task, the knowledge base or an unposted finding is even read here (R23).
    input = { pass, ...code, instructions: await instructionsOf(r.projectId), earlier: await openFindings(pr.id, r.id) };
  } else {
    const task = s.task ? await reviewTask(s.task.taskId, s.task.ref) : null;
    const pages = await reviewPages(r.projectId, s.task?.taskId ?? null, task, s.title);
    input = pass === 'task'
      ? { pass, ...code, task: task ?? { ref: s.task!.ref, title: '', description: '', comments: [] }, pages }
      : { pass, ...code, instructions: await instructionsOf(r.projectId), earlier: await openFindings(pr.id, r.id), task, pages };
  }
  return { prompt: buildReviewBrief(input), systemAppend: buildReviewRules(pass), reportSchema: reviewReportSchema(pass) };
}

async function instructionsOf(projectId: string): Promise<string> {
  const [s] = await getDb().db.select({ instructions: codeReviewSettings.instructions }).from(codeReviewSettings).where(eq(codeReviewSettings.projectId, projectId));
  return s?.instructions ?? '';
}

/** Stores what a run of the review found (R18, R19). False when its answer is not one. */
export async function reportReview(run: RunRow, outcome: RunReport['outcome'], secrets: string[]): Promise<boolean> {
  const r = run.reviewId ? await loadReview(run.reviewId) : null;
  if (!r || !isActive(r)) return true;
  const pass = passOf(r, run);
  const parsed = parseReviewReport(pass, withoutValues(withoutNul(outcome.structured ?? null), secrets));
  if (!parsed) return false;
  const report = withoutSecrets(parsed);
  const s = r.snapshot as Snapshot;
  const comparison: ReviewComparison | null = !s.task || pass === 'code' ? null
    : report.comparison ? { status: 'done', reason: null, taskId: s.task.taskId, ref: s.task.ref, ...report.comparison }
      : comparisonWithout(s.task, 'failed', 'bad_output');
  const { db } = getDb();
  if (pass === 'task') {
    if (comparison) await db.update(pullRequestReviews).set({ comparison }).where(and(eq(pullRequestReviews.id, r.id), isNull(pullRequestReviews.comparison)));
    return true;
  }
  const open = await openFindings(r.pullRequestId, r.id);
  const findings = placeFindings(r.id, newFindings(report.findings, open), s.files);
  await db.transaction(async (tx) => {
    const [stored] = await tx.update(pullRequestReviews).set({ findings, summary: report.summary, ...(pass === 'full' ? { comparison } : {}) })
      .where(and(eq(pullRequestReviews.id, r.id), isNull(pullRequestReviews.findings))).returning({ id: pullRequestReviews.id });
    const fixed = new Set(report.resolved.filter((id) => open.some((f) => f.id === id)));
    if (!stored || !fixed.size) return;
    const earlier = await tx.select().from(pullRequestReviews)
      .where(and(eq(pullRequestReviews.pullRequestId, r.pullRequestId), ne(pullRequestReviews.id, r.id), isNotNull(pullRequestReviews.findings))).for('update');
    const resolvedAt = new Date().toISOString();
    for (const e of earlier) {
      const list = e.findings as ReviewFinding[];
      if (!list.some((f) => fixed.has(f.id))) continue;
      await tx.update(pullRequestReviews).set({ findings: list.map((f) => (fixed.has(f.id) ? { ...f, resolvedAt, resolvedByReviewId: r.id } : f)) }).where(eq(pullRequestReviews.id, e.id));
    }
  });
  return true;
}

// ── After the run ──

/** The end of a run that gave no answer, in the review's words. */
function failureOf(run: RunRow | null): ReviewReason {
  if (run?.status === 'cancelled') return 'cancelled';
  switch (run?.error) {
    case 'timeout': case 'max_turns': case 'bad_output': return run.error;
    case 'max_budget': return 'run_budget';
    default: return 'run_failed';
  }
}

/** Settling, one at a time per review in this process; between processes the post's claim and the row's status decide. */
const settling = new Map<string, Promise<void>>();

export function settleReview(reviewId: string): Promise<void> {
  const next = (settling.get(reviewId) ?? Promise.resolve()).catch(() => {}).then(() => settle(reviewId));
  settling.set(reviewId, next);
  const forget = () => { if (settling.get(reviewId) === next) settling.delete(reviewId); };
  next.then(forget, forget);
  return next;
}

async function settle(reviewId: string): Promise<void> {
  let r = await loadReview(reviewId);
  if (!r || !isActive(r)) return;
  const run = await loadRunRow(r.runId);
  if (run && runIsActive(run)) return;
  if (r.findings === null) { await endReview(r, { status: 'failed', reason: failureOf(run) }); return; }
  // What the review causes from here on is the run's doing (R44 of plan 2026-11-28-001).
  await withRunOrigin(r.runId!, async () => {
    if (!r!.postFinishedAt && !await postReview(r!)) return;
    r = (await loadReview(reviewId))!;
    const task = (r.snapshot as Snapshot | null)?.task ?? null;
    if (r.context === 'code' && task && !r.comparison) {
      const second = await loadRunRow(r.taskRunId);
      if (second && runIsActive(second)) return;
      if (!r.taskRunId) {
        if (await queueTaskPass(r, task)) return;
      } else {
        await getDb().db.update(pullRequestReviews).set({ comparison: comparisonWithout(task, 'failed', failureOf(second)) })
          .where(and(eq(pullRequestReviews.id, r.id), isNull(pullRequestReviews.comparison)));
      }
      r = (await loadReview(reviewId))!;
    }
    await tellTask(r, task).catch((e) => logger.warn({ err: e, reviewId }, 'the review\'s comment on the task was not left'));
    await endReview(r, { status: 'done' });
  });
}

/** Private to the project and to ordi: the comparison of a public pull request, in a run of its own (R24). */
async function queueTaskPass(r: ReviewRow, task: { taskId: string; ref: string }): Promise<boolean> {
  const runId = await getDb().db.transaction(async (tx) => {
    const [settings] = await tx.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, r.projectId)).for('update');
    const [held] = await tx.select().from(pullRequestReviews).where(eq(pullRequestReviews.id, r.id)).for('update');
    if (!held || !isActive(held) || held.taskRunId || held.comparison) return held?.taskRunId ?? null;
    const refused = await agentBlocker(tx, r.projectId, settings?.agentUserId ?? null)
      ?? (fitsBudget(settings!, await monthSpend(tx, r.projectId)) ? null : 'budget' as const);
    if (refused) {
      await tx.update(pullRequestReviews).set({ comparison: comparisonWithout(task, 'skipped', refused) }).where(eq(pullRequestReviews.id, r.id));
      return null;
    }
    const id = await insertReviewRun(tx, {
      agentUserId: settings!.agentUserId!, projectId: r.projectId, pullRequestId: r.pullRequestId, reviewId: r.id,
      trigger: r.trigger === 'manual' ? 'manual' : 'event', requestedBy: r.requestedBy, parentRunId: r.runId, maxBudgetUsd: settings!.maxRunUsd,
    });
    await tx.update(pullRequestReviews).set({ taskRunId: id }).where(eq(pullRequestReviews.id, r.id));
    return id;
  });
  if (runId) await announceQueuedRun(runId, r.trigger);
  return Boolean(runId);
}

/** How long a claimed post is its claimant's: longer than a forge takes, shorter than anyone waits. */
const POST_CLAIM = sql`interval '2 minutes'`;
/** After this many tries at a forge that does not answer, the review is finished without it. */
const POST_ATTEMPTS = 8;

/**
 * Posts the review once (R20, R37) and records how that went. False while
 * the matter is open: another process has it, or the forge did not answer
 * and the minute sweep tries again.
 */
async function postReview(r: ReviewRow): Promise<boolean> {
  const { db } = getDb();
  const [claim] = await db.update(pullRequestReviews).set({ postClaimedAt: new Date(), postAttempts: sql`${pullRequestReviews.postAttempts} + 1` })
    .where(and(
      eq(pullRequestReviews.id, r.id), isNull(pullRequestReviews.postFinishedAt), inArray(pullRequestReviews.status, [...ACTIVE]),
      or(isNull(pullRequestReviews.postClaimedAt), lt(pullRequestReviews.postClaimedAt, sql`now() - ${POST_CLAIM}`)),
    )).returning();
  if (!claim) return Boolean((await loadReview(r.id))?.postFinishedAt);
  const finish = async (end: { reason?: ReviewReason; postedUrl?: string; forgeId?: string; unplaced?: string[] }) => {
    const findings = claim.findings as ReviewFinding[];
    await db.update(pullRequestReviews).set({
      postFinishedAt: new Date(), reason: end.reason ?? null, postedUrl: end.postedUrl ?? null, forgeId: end.forgeId ?? null,
      ...(end.unplaced?.length ? { findings: findings.map((f) => (end.unplaced!.includes(f.id) ? { ...f, inline: false } : f)) } : {}),
    }).where(eq(pullRequestReviews.id, r.id));
    return true;
  };
  try {
    const [pr] = await db.select().from(gitPullRequests).where(eq(gitPullRequests.id, r.pullRequestId));
    if (!pr) return await finish({ reason: 'closed' });
    if (!await isBound(r.projectId, pr.repositoryId)) return await finish({ reason: 'no_repository' });
    const { forge, now, head } = await refreshPullRequest(pr.repositoryId, pr.number, { patient: true });
    // An earlier try that got no answer may have been carried out all the same.
    const there = claim.postAttempts > 1 ? await reading(() => forge.findPosted(pr.number, r.id)) : null;
    if (there) return await finish({ postedUrl: there.url, forgeId: there.forgeId });
    if (now.delivery.state !== 'open') return await finish({ reason: 'closed' });
    if (claim.context === 'full' && now.delivery.repoPublic !== false) return await finish({ reason: 'became_public' });
    const findings = claim.findings as ReviewFinding[];
    const earlier = await db.select({ forgeId: pullRequestReviews.forgeId, findings: pullRequestReviews.findings }).from(pullRequestReviews)
      .where(and(eq(pullRequestReviews.pullRequestId, r.pullRequestId), ne(pullRequestReviews.id, r.id), isNotNull(pullRequestReviews.findings)));
    if (!findings.length && earlier.some((e) => e.forgeId)) return await finish({ reason: 'nothing_new' });
    const [agent] = await db.select({ name: users.name }).from(users).where(eq(users.id, claim.agentUserId ?? ''));
    // GitHub places a comment by the commit; Bitbucket on whatever is there now, where the line may be another.
    const moved = forge.provider === 'bitbucket' && !sameCommit(head, claim.headSha);
    const text = {
      provider: forge.provider, headSha: claim.headSha, agentName: agent?.name ?? 'ordi', summary: claim.summary ?? '', findings,
      resolved: earlier.flatMap((e) => (e.findings as ReviewFinding[]).filter((f) => f.resolvedByReviewId === r.id)),
      // What is said of the task leaves ordi only with a private repository (R23, R24).
      comparison: claim.context === 'full' ? claim.comparison as ReviewComparison | null : null,
      moved,
    };
    const comments = inlineComments(findings);
    const kept = new Set(moved ? comments.map((c) => c.key) : []);
    const posted = await forge.post({
      number: pr.number, reviewId: r.id, commitId: claim.headSha, body: reviewBody(text, kept), comments: moved ? [] : comments, bodyWith: (keys) => reviewBody(text, keys),
    });
    return await finish({ postedUrl: posted.url, forgeId: posted.forgeId, unplaced: [...kept, ...posted.unplaced] });
  } catch (e) {
    const failure = forgeError(e);
    logger.warn({ err: failure, reviewId: r.id, attempt: claim.postAttempts }, 'the review was not posted');
    if (failure.refused) return finish({ reason: 'forge_refused' });
    if (claim.postAttempts >= POST_ATTEMPTS) return finish({ reason: 'forge_error' });
    return false;
  }
}

/**
 * One comment by the agent on the task when the review has something to say
 * (R26): new findings, or a difference from the task the last review did not
 * name. Whoever asked by hand is mentioned, so that they hear of it.
 */
async function tellTask(r: ReviewRow, task: { taskId: string; ref: string } | null): Promise<void> {
  if (!task || !r.agentUserId || r.taskCommentedAt) return;
  const { db } = getDb();
  const findings = r.findings as ReviewFinding[];
  const comparison = r.comparison as ReviewComparison | null;
  if (!findings.length) {
    if (!differs(comparison)) return;
    const [last] = await db.select({ comparison: pullRequestReviews.comparison }).from(pullRequestReviews)
      .where(and(eq(pullRequestReviews.pullRequestId, r.pullRequestId), eq(pullRequestReviews.projectId, r.projectId), ne(pullRequestReviews.id, r.id),
        eq(pullRequestReviews.status, 'done'), sql`${pullRequestReviews.comparison} ->> 'status' = 'done'`))
      .orderBy(desc(pullRequestReviews.createdAt)).limit(1);
    const before = last?.comparison as ReviewComparison | undefined;
    if (before && comparison!.missing.length <= before.missing.length && comparison!.notAskedFor.length <= before.notAskedFor.length) return;
  }
  const [claimed] = await db.update(pullRequestReviews).set({ taskCommentedAt: new Date() })
    .where(and(eq(pullRequestReviews.id, r.id), isNull(pullRequestReviews.taskCommentedAt))).returning({ id: pullRequestReviews.id });
  if (!claimed) return;
  const pr = (await loadPullRequest(r.pullRequestId))!;
  const about = await reviewTask(task.taskId, task.ref);
  if (!about) return;
  const body = taskComment({ number: pr.number, language: languageOf(`${about.title} ${about.description}`), postedUrl: r.postedUrl, findings, comparison });
  const [asker] = r.trigger === 'manual' && r.requestedBy
    ? await db.select({ id: users.id, name: users.name, actorType: users.actorType }).from(users).where(eq(users.id, r.requestedBy)) : [];
  const mentions = asker && asker.actorType !== 'agent' && await userCanOpenProject(asker.id, r.projectId) ? [{ id: asker.id, label: asker.name }] : [];
  await addComment(await agentActor(r.agentUserId), task.taskId, { body: textToDoc(body, { mentions }), mentions: mentions.map((m) => m.id) });
}

/**
 * Every minute: reviews nobody is working on any more. One whose run ended
 * while the API was going down is settled; a post the forge did not answer
 * is tried again; one waiting for an agent that was switched off is let go,
 * so the next can start. Then what goes back to an author: a run that can no
 * longer start is ended, and findings that wait for an author that has
 * stopped since go, should the news of its end have come too early.
 */
export async function sweepReviews(): Promise<number> {
  const { db } = getDb();
  const rows = await db.select().from(pullRequestReviews).where(inArray(pullRequestReviews.status, [...ACTIVE])).orderBy(asc(pullRequestReviews.createdAt)).limit(200);
  let touched = 0;
  for (const r of rows) {
    try {
      const run = await loadRunRow(r.taskRunId ?? r.runId);
      if (run && runIsActive(run)) {
        if (run.status !== 'queued' && run.status !== 'waiting_quota') continue;
        const [agent] = await db.select({ enabled: agentProfiles.enabled, isActive: users.isActive }).from(agentProfiles)
          .innerJoin(users, eq(users.id, agentProfiles.userId)).where(eq(agentProfiles.userId, run.agentUserId));
        if (agent?.enabled && agent.isActive) continue;
        if (r.findings === null) await endReview(r, { status: 'skipped', reason: 'agent_disabled' });
        await finishRun(run.id, { status: 'cancelled', error: 'The agent is switched off' });
      } else {
        await settleReview(r.id);
      }
      touched += 1;
    } catch (e) {
      logger.warn({ err: e, reviewId: r.id }, 'review sweep failed');
    }
  }
  touched += await sweepFollowUps();
  await considerWaiting();
  return touched;
}
