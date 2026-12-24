/**
 * A failed build of a pull request (plan 2026-12-24-001, U4, R32-R35): when
 * somebody looks at it, who that is, and what becomes of the answer.
 *
 * One row per commit (pull_request_builds) that moves waiting → sent, or
 * waiting → queued → running → done | failed, or ends as skipped. While it
 * waits, due_at says when the forge is asked again, so a restart loses
 * nothing: the minute sweep takes what is due. Whoever takes a row moves
 * due_at on first, which is the claim, and after a crash the retry.
 *
 * The author, an ordi agent with a round left, gets the failure through
 * sendToAuthor (follow-ups.ts), as it gets a review's findings. In any other
 * case the project's agent reads the logs and says on the task what it found.
 * Nothing of it is ever posted to the forge (R34).
 */
import { getDb, schema, eq, and, asc, inArray, isNull, lte, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  buildBuildBrief, buildBuildRules, buildReportSchema, parseBuildReport, textToDoc,
  type BuildCheck, type BuildReason, type BuildReport, type BuildStatus, type DiffFile, type ReviewFollowUpStatus, type ReviewNotSentReason,
} from '@ordi/shared';
import { publishEvent } from '../../core/events';
import { withRunOrigin } from '../../core/request-client';
import { ApiException } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { ReviewRunEnded, type PreparedReview } from '../agents/review-hooks';
import type { RunReport } from '../agents/run-backend';
import { agentActor } from '../agents/run-service';
import { activeRunForTask, announceQueuedRun, announceTaskRun, finishRun, insertReviewRun, type DbOrTx, type RunRow } from '../agents/runs';
import { pullRequestTasks, sameCommit, type PullRequestRow } from '../integrations/pull-requests';
import { addComment } from '../projects/service';
import { agentBlocker, fitsBudget, isBound, monthSpend, pickProject, projectsOfRepository } from './admission';
import { cleanerFor, nameChecks, readChecks, SecretsUnavailable, type NamedCheck, type ReadChecks } from './checks';
import { reviewTask } from './context';
import { buildComment, buildWithoutSecrets, languageOf, withoutValues } from './findings';
import { askAboutBuild, authorMayWork, authorOf, holdPullRequest, sendToAuthor, type Sent } from './follow-ups';
import { forgeError, forgeOf, reading, type FailedCheck } from './forge';
import { changeBlocker, failureOf, instructionsOf, loadPullRequest, loadRunRow, refreshPullRequest, runIsActive, withoutNul, type Refreshed } from './service';

const { codeReviewSettings, pullRequestBuilds, gitPullRequests, agentRuns, agentProfiles, users } = schema;

export type BuildRow = typeof pullRequestBuilds.$inferSelect;

/** From the first failure to the look at it, so that checks failing together are read together (R32). */
export const BUILD_WAIT_MS = 3 * 60_000;
/** How long a row that is being looked at is its claimant's; when the forge did not answer, also the time to the next try. */
const CLAIM_MS = 2 * 60_000;
const ATTEMPTS = 8;

const READING = ['queued', 'running'] as const;
const OPEN = ['waiting', ...READING] as const;

/** What the run was given (pull_request_builds.snapshot), without a secret in it. */
interface Snapshot {
  headRef: string;
  baseRef: string | null;
  isFork: boolean;
  files: DiffFile[];
  filesOmitted: number;
  checks: BuildCheck[];
  alsoFailing: string[];
}

export async function loadBuild(id: string): Promise<BuildRow | null> {
  const [row] = await getDb().db.select().from(pullRequestBuilds).where(eq(pullRequestBuilds.id, id));
  return row ?? null;
}

/** News of the project alone: its pages refresh. No automation can start on it. */
async function publishBuild(tx: DbOrTx, b: BuildRow, number: number): Promise<void> {
  await publishEvent(tx, {
    type: 'pull_request.build_read', aggregateType: 'pull_request', aggregateId: b.pullRequestId,
    payload: { projectId: b.projectId, pullRequestId: b.pullRequestId, buildId: b.id, number: String(number), status: b.status, reason: b.reason },
    actorId: b.agentUserId, actorType: b.agentUserId ? 'agent' : 'system',
  });
}

async function endBuild(b: Pick<BuildRow, 'id'>, status: Extract<BuildStatus, 'done' | 'skipped' | 'failed'>, reason: BuildReason | null): Promise<boolean> {
  return getDb().db.transaction(async (tx) => {
    const [row] = await tx.update(pullRequestBuilds).set({
      status, reason, dueAt: null, snapshot: null, finishedAt: new Date(),
      // It waits for the author no longer. What else is known of the author stays.
      followUp: sql`nullif(${pullRequestBuilds.followUp}, 'waiting')`,
    })
      .where(and(eq(pullRequestBuilds.id, b.id), inArray(pullRequestBuilds.status, [...OPEN]))).returning();
    if (!row) return false;
    const [pr] = await tx.select({ number: gitPullRequests.number }).from(gitPullRequests).where(eq(gitPullRequests.id, row.pullRequestId));
    await publishBuild(tx, row, pr?.number ?? 0);
    return true;
  });
}

// ── The first failure ──

/**
 * Whether the failed checks of the head commit are looked at, and if so,
 * when. Safe to call for every event about the pull request: a commit has one
 * row, whatever came of it. `projectId`: the project the event is addressed to.
 */
export async function noteFailedBuild(pullRequestId: string, projectId: string): Promise<void> {
  const pr = await loadPullRequest(pullRequestId);
  if (!pr || pr.state !== 'open' || !sameCommit(pr.ciFailedSha, pr.headSha)) return;
  // A person's draft is unfinished by its own word. An agent is done when it opens one.
  if (pr.draft && !await authorOf(pr)) return;
  const reacting = await pickProject(pr, (await projectsOfRepository(pr.repositoryId)).filter((p) => p.settings?.ciEnabled), 'ciEnabledAt');
  if (!reacting || reacting.projectId !== projectId) return;
  await getDb().db.transaction(async (tx) => {
    const held = await holdPullRequest(tx, pr.id);
    if (!held || held.state !== 'open' || !sameCommit(held.headSha, pr.headSha)) return;
    const known = await tx.select({ headSha: pullRequestBuilds.headSha }).from(pullRequestBuilds).where(eq(pullRequestBuilds.pullRequestId, pr.id));
    if (known.some((b) => sameCommit(b.headSha, held.headSha))) return;
    const [row] = await tx.insert(pullRequestBuilds).values({
      id: ulid(), pullRequestId: pr.id, projectId: reacting.projectId, headSha: held.headSha, dueAt: new Date(Date.now() + BUILD_WAIT_MS),
    }).returning();
    await publishBuild(tx, row!, held.number);
  });
}

// ── The decision ──

/**
 * Looks at a failed build whose time has come: asks the forge again, and
 * gives it to the author or to the project's agent (R32, R35).
 */
export async function considerBuild(id: string): Promise<void> {
  const { db } = getDb();
  const [b] = await db.update(pullRequestBuilds).set({ dueAt: new Date(Date.now() + CLAIM_MS), attempts: sql`${pullRequestBuilds.attempts} + 1` })
    .where(and(eq(pullRequestBuilds.id, id), eq(pullRequestBuilds.status, 'waiting'), lte(pullRequestBuilds.dueAt, new Date()))).returning();
  if (!b) return;
  const pr = await loadPullRequest(b.pullRequestId);
  const [settings] = await db.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, b.projectId));
  if (!pr || !settings?.ciEnabled) { await endBuild(b, 'skipped', 'switched_off'); return; }
  if (!await isBound(b.projectId, pr.repositoryId)) { await endBuild(b, 'skipped', 'no_repository'); return; }
  const now = await failingNow(b, pr);
  if ('reason' in now) {
    if (now.reason === 'forge_error') await again(b, now.reason);
    else await endBuild(b, 'skipped', now.reason);
    return;
  }
  let checks: NamedCheck[];
  try {
    checks = nameChecks(now.failed, await cleanerFor(pr.repositoryId));
  } catch (e) {
    if (!(e instanceof SecretsUnavailable)) throw e;
    // Even a name may hold what nobody can recognise now.
    await again(b, 'secrets_unavailable');
    return;
  }
  await decide(b, now.fresh, checks, changeBlocker(now.fresh.forge.provider, now.fresh.now, settings));
}

/** Somebody did not answer: the claim runs out and the sweep asks again, a number of times. */
async function again(b: BuildRow, reason: Extract<BuildReason, 'forge_error' | 'secrets_unavailable'>): Promise<void> {
  if (b.attempts >= ATTEMPTS) await endBuild(b, 'failed', reason);
}

/** The commit and its failing checks as the forge has them, or why there is nothing to do about them. */
async function failingNow(b: BuildRow, pr: PullRequestRow, opts: { patient?: boolean } = {}): Promise<{ fresh: Refreshed; failed: FailedCheck[] } | { reason: BuildReason }> {
  let fresh: Refreshed;
  try {
    fresh = await refreshPullRequest(pr.repositoryId, pr.number, opts);
  } catch (e) {
    return { reason: forgeError(e).refused ? 'forge_refused' : 'forge_error' };
  }
  const { now, head, forge } = fresh;
  if (now.delivery.state !== 'open') return { reason: 'closed' };
  if (!sameCommit(head, b.headSha)) return { reason: 'head_moved' };
  if (now.delivery.draft && !await authorOf(pr)) return { reason: 'draft' };
  try {
    const failed = await (opts.patient ? reading(() => forge.failedChecks(head)) : forge.failedChecks(head));
    return failed.length ? { fresh, failed } : { reason: 'recovered' };
  } catch (e) {
    return { reason: forgeError(e).refused ? 'checks_not_readable' : 'forge_error' };
  }
}

/** Refusals that end the matter: the commit no longer counts, for anybody. */
const OVER: readonly ReviewNotSentReason[] = ['closed', 'head_moved'];

/**
 * Who takes it, decided with the pull request held, and saved together with
 * the run and with the comment that asks a person.
 */
async function decide(taken: BuildRow, fresh: Refreshed, checks: NamedCheck[], change: BuildReason | null): Promise<void> {
  // Whoever pushed the commit caused what follows: with an agent's own push, that starts no automation.
  const origin = fresh.pr.headRunId;
  const within = <T>(fn: () => Promise<T>): Promise<T> => (origin ? withRunOrigin(origin, fn) : fn());
  const done = await within(() => getDb().db.transaction(async (tx) => {
    const pr = await holdPullRequest(tx, taken.pullRequestId);
    const [b] = await tx.select().from(pullRequestBuilds).where(and(eq(pullRequestBuilds.id, taken.id), eq(pullRequestBuilds.status, 'waiting'))).for('update');
    if (!pr || !b) return null;
    const save = async (set: Partial<BuildRow>) => {
      const [row] = await tx.update(pullRequestBuilds).set({ dueAt: null, checks, ...set }).where(eq(pullRequestBuilds.id, b.id)).returning();
      await publishBuild(tx, row!, pr.number);
    };
    let followUp: { followUp: ReviewFollowUpStatus | null; followUpReason: string | null } = { followUp: b.followUp as ReviewFollowUpStatus | null, followUpReason: b.followUpReason };
    // Refused to the author once already (it was sent, and could not start any more): the project's agent has it.
    if (b.followUp !== 'not_sent') {
      const sent: Sent = await sendToAuthor(tx, pr, {
        trigger: 'ci', projectId: b.projectId, reviewId: null, buildId: b.id, headSha: b.headSha, since: b.createdAt, by: { kind: 'ordi' }, waited: b.followUp === 'waiting',
      });
      if (sent.outcome === 'sent') {
        await save({ status: 'sent', followUp: 'sent', followUpReason: null, followUpRunId: sent.runId, finishedAt: new Date() });
        return { sent };
      }
      if (sent.outcome === 'waiting') { await save({ followUp: 'waiting', attempts: 0 }); return null; }
      if (sent.outcome === 'refused' && (OVER as readonly string[]).includes(sent.reason)) {
        await save({ status: 'skipped', reason: sent.reason, followUp: null, finishedAt: new Date() });
        return null;
      }
      followUp = sent.outcome === 'needs_person' ? { followUp: 'needs_person', followUpReason: null }
        : sent.reason === 'not_by_agent' ? { followUp: null, followUpReason: null } : { followUp: 'not_sent', followUpReason: sent.reason };
      if (sent.outcome === 'needs_person') await askAboutBuild(tx, pr, sent.author, checks);
    }
    // The project's agent, by the admission of a review: the month is counted with the settings held (R38).
    const [settings] = await tx.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, b.projectId)).for('update');
    const agentUserId = settings?.agentUserId ?? null;
    const refused: BuildReason | null = await agentBlocker(tx, b.projectId, agentUserId) ?? change ?? (fitsBudget(settings!, await monthSpend(tx, b.projectId)) ? null : 'budget');
    if (refused) {
      await save({ status: 'skipped', reason: refused, agentUserId, finishedAt: new Date(), ...followUp });
      return null;
    }
    const runId = await insertReviewRun(tx, {
      agentUserId: agentUserId!, projectId: b.projectId, pullRequestId: pr.id, buildId: b.id, trigger: 'event', requestedBy: null, maxBudgetUsd: settings!.maxRunUsd,
    });
    await save({ status: 'queued', agentUserId, runId, ...followUp });
    return { runId };
  }));
  if (done?.sent) await within(() => announceTaskRun(done.sent.runId, done.sent.input));
  else if (done) await announceQueuedRun(done.runId, 'auto');
}

// ── The run of the project's agent ──

/** What the run reads: the commit that failed, never a newer one, and its checks as they are now. Throws ReviewRunEnded. */
export async function prepareBuild(run: RunRow): Promise<PreparedReview> {
  const b = run.buildId ? await loadBuild(run.buildId) : null;
  if (!b || !(READING as readonly string[]).includes(b.status) || b.runId !== run.id) throw new ReviewRunEnded('cancelled', 'The failed build is settled');
  if (b.report !== null) throw new ReviewRunEnded('succeeded', 'The run has already reported');
  const refuse = async (reason: BuildReason): Promise<never> => {
    const broke = reason === 'forge_error' || reason === 'secrets_unavailable';
    await endBuild(b, broke ? 'failed' : 'skipped', reason);
    throw new ReviewRunEnded(broke ? 'failed' : 'cancelled', `The failed build is not read: ${reason}`);
  };
  const { db } = getDb();
  const [settings] = await db.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, b.projectId));
  if (!settings?.ciEnabled) return refuse('switched_off');
  const blocked = await agentBlocker(db, b.projectId, run.agentUserId);
  if (blocked) return refuse(blocked);
  const pr = await loadPullRequest(b.pullRequestId);
  if (!pr) return refuse('closed');
  if (!await isBound(b.projectId, pr.repositoryId)) return refuse('no_repository');
  const now = await failingNow(b, pr, { patient: true });
  if ('reason' in now) return refuse(now.reason);
  const { fresh, failed } = now;
  const { forge, head } = fresh;
  const over = changeBlocker(forge.provider, fresh.now, settings);
  if (over) return refuse(over as BuildReason);

  let read: ReadChecks;
  let listed: Awaited<ReturnType<typeof forge.files>>;
  let repo: PreparedReview['repo'];
  try {
    [read, listed, repo] = await Promise.all([readChecks(forge, head, failed), reading(() => forge.files(pr.number)), reading(() => forge.readBinding())]);
  } catch (e) {
    if (e instanceof SecretsUnavailable) return refuse('secrets_unavailable');
    return refuse(forgeError(e).refused ? 'forge_refused' : 'forge_error');
  }
  if (listed.headSha && !sameCommit(listed.headSha, head)) return refuse('head_moved');
  if (!read.telling) return refuse(read.denied ? 'logs_not_readable' : 'nothing_to_read');
  const d = fresh.now.delivery;
  const snapshot: Snapshot = {
    headRef: d.headRef, baseRef: d.baseRef, isFork: d.isFork, files: listed.files, filesOmitted: Math.max(0, fresh.now.changedFiles - listed.files.length),
    checks: read.checks, alsoFailing: read.alsoFailing,
  };
  const [taking] = await db.update(pullRequestBuilds).set({ status: 'running', attempts: 0, checks: read.named, snapshot: withoutNul(snapshot) })
    .where(and(eq(pullRequestBuilds.id, b.id), inArray(pullRequestBuilds.status, [...READING]))).returning({ id: pullRequestBuilds.id });
  if (!taking) throw new ReviewRunEnded('cancelled', 'The failed build is settled');
  return { repo, checkout: { sha: head, refs: forge.checkoutRefs({ number: pr.number, headRef: d.headRef }) } };
}

/** The task of the reading project, with the language ordi and its agent write to it in. */
async function taskOf(b: BuildRow, pr: PullRequestRow): Promise<{ id: string; language: ReturnType<typeof languageOf> } | null> {
  const linked = (await pullRequestTasks(pr)).get(b.projectId);
  const about = linked && await reviewTask(linked.taskId, linked.ref);
  return about ? { id: linked.taskId, language: languageOf(`${about.title} ${about.description}`) } : null;
}

export async function startBuild(run: RunRow, blockId: string): Promise<{ prompt: string; systemAppend: string; reportSchema: Record<string, unknown> }> {
  const b = (await loadBuild(run.buildId!))!;
  const pr = (await loadPullRequest(b.pullRequestId))!;
  const s = b.snapshot as Snapshot;
  const forge = await forgeOf(pr.repositoryId);
  return {
    prompt: buildBuildBrief({
      blockId, language: (await taskOf(b, pr))?.language === 'uk' ? 'Ukrainian' : 'English', instructions: await instructionsOf(b.projectId),
      pullRequest: { number: pr.number, repository: forge?.repository.fullName ?? '', headSha: b.headSha, headRef: s.headRef, baseRef: s.baseRef, isFork: s.isFork },
      checks: s.checks, alsoFailing: s.alsoFailing, files: s.files, filesOmitted: s.filesOmitted,
    }),
    systemAppend: buildBuildRules(), reportSchema: buildReportSchema(),
  };
}

/** Stores what the run found (R34). False when its answer is not a report. */
export async function reportBuild(run: RunRow, outcome: RunReport['outcome'], secrets: string[]): Promise<boolean> {
  const parsed = parseBuildReport(withoutValues(withoutNul(outcome.structured ?? null), secrets));
  if (!parsed) return false;
  await getDb().db.update(pullRequestBuilds).set({ report: buildWithoutSecrets(parsed) })
    .where(and(eq(pullRequestBuilds.id, run.buildId!), eq(pullRequestBuilds.runId, run.id), isNull(pullRequestBuilds.report), inArray(pullRequestBuilds.status, [...READING])));
  return true;
}

/** The run is over: its report goes to the task, or the record says why there is none. */
export async function settleBuild(id: string): Promise<void> {
  const b = await loadBuild(id);
  if (!b || !(READING as readonly string[]).includes(b.status)) return;
  const run = await loadRunRow(b.runId);
  if (run && runIsActive(run)) return;
  if (!b.report) { await endBuild(b, 'failed', failureOf(run)); return; }
  // What the agent writes is its run's doing: it starts no automation and no other agent (R44 of plan 2026-11-28-001).
  try {
    await withRunOrigin(b.runId!, () => explain(b));
  } catch (e) {
    // Nothing of it was saved, so the sweep tries again; not for ever, should it be the comment itself.
    const [tried] = await getDb().db.update(pullRequestBuilds).set({ attempts: sql`${pullRequestBuilds.attempts} + 1` }).where(eq(pullRequestBuilds.id, id)).returning();
    if (!tried || tried.attempts < ATTEMPTS) throw e;
    logger.warn({ err: e, buildId: id }, 'the explanation of the failed build could not be left on the task');
    await endBuild(b, 'done', 'task_not_told');
  }
}

/** The comment on the task and the end of the build, saved together: neither is there without the other (R34). */
async function explain(b: BuildRow): Promise<void> {
  const { db } = getDb();
  const pr = await loadPullRequest(b.pullRequestId);
  const task = pr && await taskOf(b, pr);
  const actor = task && b.agentUserId ? await agentActor(b.agentUserId) : null;
  await db.transaction(async (tx) => {
    // Taken first: whoever settles it at the same time waits here, and finds it done.
    const [held] = await tx.select({ id: pullRequestBuilds.id }).from(pullRequestBuilds)
      .where(and(eq(pullRequestBuilds.id, b.id), inArray(pullRequestBuilds.status, [...READING]))).for('update');
    if (!held) return;
    let told: Partial<BuildRow> = {};
    if (actor) {
      const text = buildComment({ number: pr!.number, headSha: b.headSha, language: task!.language, checks: b.checks as NamedCheck[], report: b.report as BuildReport });
      try {
        await addComment(actor, task!.id, { body: textToDoc(text), mentions: [] }, tx);
        told = { taskCommentedAt: new Date() };
      } catch (e) {
        if (!(e instanceof ApiException)) throw e;
        // An agent that may only read the project, for one. The report stays with the pull request.
        logger.warn({ err: e, buildId: b.id }, 'the agent may not leave its explanation of the failed build on the task');
        told = { reason: 'task_not_told' satisfies BuildReason };
      }
    }
    const [row] = await tx.update(pullRequestBuilds).set({ status: 'done', reason: null, dueAt: null, snapshot: null, finishedAt: new Date(), ...told }).where(eq(pullRequestBuilds.id, b.id)).returning();
    await publishBuild(tx, row!, pr?.number ?? 0);
  });
}

// ── What is left behind ──

/**
 * Builds that waited for the pull request's author, whose run has ended: they
 * are due now. So are those of an author that may not go on, since no worker
 * takes up a run of an agent switched off or of a task deleted: the project's
 * agent has them then.
 */
export async function considerWaitingBuilds(taskId?: string, agentUserId?: string): Promise<void> {
  const { db } = getDb();
  const rows = await db.select({ id: pullRequestBuilds.id, pullRequestId: pullRequestBuilds.pullRequestId, taskId: agentRuns.taskId, agentUserId: agentRuns.agentUserId }).from(pullRequestBuilds)
    .innerJoin(gitPullRequests, eq(gitPullRequests.id, pullRequestBuilds.pullRequestId))
    .innerJoin(agentRuns, eq(agentRuns.id, gitPullRequests.openedRunId))
    .where(and(eq(pullRequestBuilds.status, 'waiting'), isNull(pullRequestBuilds.dueAt),
      taskId ? eq(agentRuns.taskId, taskId) : undefined, agentUserId ? eq(agentRuns.agentUserId, agentUserId) : undefined))
    .orderBy(asc(pullRequestBuilds.createdAt)).limit(200);
  for (const row of rows) {
    if (row.taskId && await activeRunForTask(row.taskId, row.agentUserId) && await authorMayWork(row.pullRequestId)) continue;
    await db.update(pullRequestBuilds).set({ dueAt: new Date() }).where(and(eq(pullRequestBuilds.id, row.id), eq(pullRequestBuilds.status, 'waiting'), isNull(pullRequestBuilds.dueAt)));
    await considerBuild(row.id);
  }
}

/** Every minute: builds whose time has come, and those whose run ended, or can never start, without anybody hearing of it. */
export async function sweepBuilds(): Promise<void> {
  const { db } = getDb();
  const attempt = (id: string, fn: () => Promise<unknown>) => fn().catch((e) => logger.warn({ err: e, buildId: id }, 'failed build sweep failed'));
  for (const b of await db.select().from(pullRequestBuilds).where(inArray(pullRequestBuilds.status, [...READING])).orderBy(asc(pullRequestBuilds.createdAt)).limit(200)) {
    await attempt(b.id, async () => {
      const run = await loadRunRow(b.runId);
      if (!run || !runIsActive(run)) return settleBuild(b.id);
      if (run.status !== 'queued' && run.status !== 'waiting_quota') return;
      const [agent] = await db.select({ enabled: agentProfiles.enabled, isActive: users.isActive }).from(agentProfiles)
        .innerJoin(users, eq(users.id, agentProfiles.userId)).where(eq(agentProfiles.userId, run.agentUserId));
      if (agent?.enabled && agent.isActive) return;
      await endBuild(b, 'skipped', 'agent_disabled');
      await finishRun(run.id, { status: 'cancelled', error: 'The agent is switched off' });
    });
  }
  await attempt('waiting', () => considerWaitingBuilds());
  const due = await db.select({ id: pullRequestBuilds.id }).from(pullRequestBuilds)
    .where(and(eq(pullRequestBuilds.status, 'waiting'), lte(pullRequestBuilds.dueAt, new Date()))).orderBy(asc(pullRequestBuilds.dueAt)).limit(50);
  for (const { id } of due) await attempt(id, () => considerBuild(id));
}
