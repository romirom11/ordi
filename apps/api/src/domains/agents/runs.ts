/**
 * Agent runs (plan 2026-09-05-001, R12-R16, R27-R33, R50). Queueing, claiming
 * with SKIP LOCKED, the per-run identity token, and the lifecycle that the
 * worker drives. The task page reads runs through the task's own visibility.
 */
import { getDb, schema, eq, and, desc, inArray, isNull, or, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { AGENT_RUN_ACTIVE_STATUSES, ASSISTANT_CLIENT_LABEL, messengerScopes, type AgentRunTrigger, type AutomationDryRunSpec } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { generateToken, sha256 } from '../../lib/crypto';
import { writeActivity } from '../../core/activity';
import { broadcaster, emit } from '../../core/events';
import { originRunId } from '../../core/request-client';
import { loadRolePermissions } from '../../core/rbac';
import { accessibleProjectIds, assertProject, effectiveProjectRole } from '../../core/access';
import { assertCanAssignAgents } from './profiles';
import { recordRunEvent, listRunEvents, runTokenName } from './run-events';
import { isUlid } from './pasted-secrets';
import type { RuntimeUsage } from './runtime';
import type { RunSubject } from './run-backend';
import { assistantHooks, isPersonRun } from './assistant-hooks';
import { automationHooks } from './automation-hooks';
import { reviewHooks, type FollowUpStop } from './review-hooks';
import { estimatedUsage } from './review-spend';
import { addUsage } from './runtime/usage';

const { agentRuns, agentProfiles, apiTokens, users, tasks, comments } = schema;

export type RunRow = typeof agentRuns.$inferSelect;

type Db = ReturnType<typeof getDb>['db'];
/** The database, or a transaction on it: the automation ticker queues a run inside its own. */
export type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

export interface RunView {
  id: string;
  agentUserId: string;
  agentName: string;
  subject: RunSubject;
  taskId: string | null;
  projectId: string | null;
  /** For a run that reviews, or that fixes what a review found (trigger `review`): the pull request and the review. */
  pullRequestId: string | null;
  reviewId: string | null;
  /** For a run that explains a failed build, or fixes it (trigger `ci`): the build. */
  buildId: string | null;
  /** A follow-up's round on its pull request; null for one a person sent, or whose round was given back. */
  round: number | null;
  /** Who sent the follow-up; null for ordi itself. */
  sentBy: string | null;
  trigger: string;
  status: string;
  runtime: string;
  sessionId: string | null;
  parentRunId: string | null;
  requestedBy: string | null;
  commentId: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  branch: string | null;
  prUrl: string | null;
  summary: string | null;
  error: string | null;
  usage: Record<string, unknown>;
  claimedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

function toView(row: RunRow & { agentName?: string | null }): RunView {
  return {
    id: row.id, agentUserId: row.agentUserId, agentName: row.agentName ?? '', subject: row.subject as RunSubject, taskId: row.taskId, projectId: row.projectId,
    pullRequestId: row.pullRequestId, reviewId: row.reviewId, buildId: row.buildId, round: row.round, sentBy: row.sentBy, trigger: row.trigger, status: row.status, runtime: row.runtime, sessionId: row.sessionId, parentRunId: row.parentRunId,
    requestedBy: row.requestedBy, commentId: row.commentId, attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null, branch: row.branch, prUrl: row.prUrl,
    summary: row.summary, error: row.error, usage: (row.usage as Record<string, unknown>) ?? {},
    claimedAt: row.claimedAt?.toISOString() ?? null, startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), version: row.version,
  };
}

export interface QueueRunInput {
  agentUserId: string;
  taskId: string;
  projectId: string;
  trigger: AgentRunTrigger;
  /** Lends the run this person's access to project secrets; always null for `review` and `ci`, which name `sentBy`. */
  requestedBy: string | null;
  commentId?: string | null;
  parentRunId?: string | null;
  /** Session to resume (follow-ups and retries). */
  sessionId?: string | null;
  /** Branch of the previous run, so a renamed task does not start a second one. */
  branch?: string | null;
  /** A follow-up on the agent's own pull request (domains/reviews/follow-ups.ts). */
  followUp?: { pullRequestId: string; reviewId: string | null; buildId: string | null; round: number | null; startSha: string | null; sentBy: string | null; prUrl: string | null };
  actorType?: 'user' | 'agent' | 'system' | 'integration';
  /**
   * The run whose write asks for this one, null when a person does
   * (agent_runs.origin_run_id). Left out: the run whose token made the request, if one did.
   */
  originRunId?: string | null;
}

/**
 * The broadcaster message that wakes the agent workers when a run may have
 * become claimable (plan 2026-11-28-001, KTD9): one is queued, re-queued or
 * parked, or a run ends and frees its agent's concurrency. The in-process
 * worker's claim and a standalone worker's long poll wait on it. It carries
 * no scope, so the SSE stream delivers it to nobody.
 *
 * The broadcaster is per process: a run queued on another API replica wakes
 * no one here, and a claim then sees it on its next read of the queue, at
 * most CLAIM_RECHECK_MS (5 s) later.
 */
export const RUN_QUEUED_WAKE = 'agent.worker_wake';

export function wakeRunWorkers(runId: string): void {
  broadcaster.broadcast({ event: RUN_QUEUED_WAKE, data: { runId } });
}

/**
 * Queue a run unless the task already has an active one (R13). Returns the
 * run id, or null when coalesced – the active run's finalizer picks the
 * newer comments up as a follow-up.
 */
export async function queueRun(input: QueueRunInput): Promise<string | null> {
  const id = await insertTaskRun(getDb().db, input);
  if (id) await announceTaskRun(id, input);
  return id;
}

/**
 * The row of queueRun, in `db` – a transaction of the caller's, which
 * announces the run with announceTaskRun once it has committed.
 */
export async function insertTaskRun(db: DbOrTx, input: QueueRunInput): Promise<string | null> {
  const [profile] = await db.select().from(agentProfiles).where(eq(agentProfiles.userId, input.agentUserId));
  if (!profile) return null;
  // An agent reaches only the projects it is a member of, so a run anywhere
  // else would fail on its first read. Assignment already refuses a
  // non-member; this covers an @-mention and an agent removed from the project.
  const [membership] = await db.select({ userId: schema.projectMembers.userId }).from(schema.projectMembers)
    .where(and(eq(schema.projectMembers.projectId, input.projectId), eq(schema.projectMembers.userId, input.agentUserId)));
  if (!membership) return null;
  const id = ulid();
  try {
    // A savepoint: the refusal below must not end the caller's transaction.
    await db.transaction((sp) => sp.insert(agentRuns).values({
      id, agentUserId: input.agentUserId, taskId: input.taskId, projectId: input.projectId,
      trigger: input.trigger, status: 'queued', runtime: profile.runtime,
      requestedBy: input.requestedBy, commentId: input.commentId ?? null, parentRunId: input.parentRunId ?? null,
      sessionId: input.sessionId ?? null, branch: input.branch ?? null, ...input.followUp,
      originRunId: input.originRunId === undefined ? originRunId() : input.originRunId,
    }));
  } catch (e) {
    // The partial unique index refuses a second active run per task.
    if ((e as { code?: string }).code === '23505') return null;
    throw e;
  }
  return id;
}

/** A queued task run's first log line, its news and the task's activity, and the workers woken for it. */
export async function announceTaskRun(id: string, input: QueueRunInput): Promise<void> {
  const { db } = getDb();
  const by = input.requestedBy ?? input.followUp?.sentBy ?? null;
  await recordRunEvent(id, 'status', { status: 'queued', trigger: input.trigger });
  await emit({
    type: 'agent.run_queued', aggregateType: 'agent_run', aggregateId: id,
    payload: { runId: id, taskId: input.taskId, projectId: input.projectId, agentUserId: input.agentUserId, trigger: input.trigger, requestedBy: by },
    actorId: by, actorType: input.actorType ?? 'system',
  });
  await writeActivity(db, {
    entityType: 'task', entityId: input.taskId, action: 'agent_run_queued',
    actorId: by, actorType: input.actorType ?? 'system', diff: { runId: id, agentUserId: input.agentUserId, trigger: input.trigger },
  });
  // Last: the run is fully recorded before a worker can pick it up.
  wakeRunWorkers(id);
}

export interface QueueSubjectRunInput {
  subject: Exclude<RunSubject, 'task' | 'pull_request'>;
  /** The conversation's or the automation's id. */
  subjectId: string;
  agentUserId: string;
  /** What the run is asked: the person's message or the automation's instruction. */
  prompt: string;
  trigger: 'message' | 'schedule' | 'event' | 'manual';
  requestedBy: string | null;
  parentRunId?: string | null;
  /** The conversation's runtime session, resumed by this turn. */
  sessionId?: string | null;
  /** When it was queued, by the caller's clock: the automation ticker counts its hourly runs by it. Default now. */
  createdAt?: Date;
  /** The event an automation's run was started by (trigger = 'event'). */
  eventId?: string | null;
  /** A dry run (automations/dry-run.ts): the automation as it is tried. Its run changes nothing. */
  dryRun?: AutomationDryRunSpec | null;
}

/**
 * Queue a run that belongs to a conversation or an automation (plan
 * 2026-11-28-001, R10-R12): no task, no project, no repository. Returns
 * null when the conversation already has an active turn (R11), which the
 * caller queues behind it, or the automation an active run. Announcing the run is the caller's: nothing of a
 * task's run (its outbox events, the task's activity) applies.
 */
export async function queueSubjectRun(input: QueueSubjectRunInput): Promise<string | null> {
  const id = await insertSubjectRun(getDb().db, input);
  if (id) await announceQueuedRun(id, input.trigger);
  return id;
}

/**
 * The row of queueSubjectRun, in `db` – a transaction of the caller's,
 * which announces the run with announceQueuedRun once it has committed: a
 * worker must not claim a run its transaction may still roll back.
 */
export async function insertSubjectRun(db: DbOrTx, input: QueueSubjectRunInput): Promise<string | null> {
  // The id names the run's directories on the worker (workspace.subjectDir).
  if (!isUlid(input.subjectId)) throw err.validation(`Not a ${input.subject} id`, { subjectId: input.subjectId });
  const [profile] = await db.select().from(agentProfiles).where(eq(agentProfiles.userId, input.agentUserId));
  // A person's own run – the ordi assistant, a personal automation – has no
  // agent profile behind it, and runs Claude Code, the one runtime that can
  // be held to MCP alone (R13).
  const runtime = profile?.runtime ?? (isPersonRun({ subject: input.subject }, false) ? 'claude_code' : null);
  if (!runtime) return null;
  const id = ulid();
  try {
    // A savepoint: the refusal below must not end the caller's transaction.
    await db.transaction((sp) => sp.insert(agentRuns).values({
      id, agentUserId: input.agentUserId, subject: input.subject,
      conversationId: input.subject === 'conversation' ? input.subjectId : null,
      automationId: input.subject === 'automation' ? input.subjectId : null, eventId: input.eventId ?? null, dryRun: input.dryRun ?? null,
      trigger: input.trigger, status: 'queued', runtime, prompt: input.prompt,
      requestedBy: input.requestedBy, parentRunId: input.parentRunId ?? null, sessionId: input.sessionId ?? null,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    }));
  } catch (e) {
    // The partial unique indexes refuse a second active run per conversation or automation.
    if ((e as { code?: string }).code === '23505') return null;
    throw e;
  }
  return id;
}

/**
 * The row of a run that reads a pull request (plan 2026-12-24-001), in the
 * caller's transaction: it is counted against the budget there, and
 * announced once that has committed (announceQueuedRun). The caller has
 * checked the agent and its runtime.
 */
export async function insertReviewRun(db: DbOrTx, input: {
  agentUserId: string; projectId: string; pullRequestId: string; trigger: 'event' | 'manual'; requestedBy: string | null; parentRunId?: string | null;
  /** What it is for: a review, or a failed build. */
  reviewId?: string; buildId?: string;
  /** The project's limit for one run, as it is now (R38). */
  maxBudgetUsd: string;
}): Promise<string> {
  const id = ulid();
  await db.insert(agentRuns).values({ id, subject: 'pull_request', status: 'queued', runtime: 'claude_code', prompt: '', ...input });
  return id;
}

/** A queued run's first log line, and the workers woken for it. */
export async function announceQueuedRun(id: string, trigger: string): Promise<void> {
  await recordRunEvent(id, 'status', { status: 'queued', trigger });
  wakeRunWorkers(id);
}

/** The active run of this agent on the task (the unique index allows one per task and agent). */
export async function activeRunForTask(taskId: string, agentUserId: string, db: DbOrTx = getDb().db): Promise<RunRow | null> {
  const [row] = await db.select().from(agentRuns)
    .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.agentUserId, agentUserId), inArray(agentRuns.status, [...AGENT_RUN_ACTIVE_STATUSES])));
  return row ?? null;
}

/** A run that goes back to the agent's own pull request (domains/reviews/follow-ups.ts). */
export const isFollowUp = (run: Pick<RunRow, 'trigger'>): boolean => run.trigger === 'review' || run.trigger === 'ci';

/**
 * A person's comment that would have started the agent now, had a follow-up
 * not taken its place: kept on that run, which passes it on at its end. An
 * ordinary run in its place finds the comment by when it was written. False:
 * no follow-up is going on, or it has just ended.
 */
export async function passToFollowUp(taskId: string, agentUserId: string, commentId: string): Promise<boolean> {
  const taken = await getDb().db.update(agentRuns).set({ waitingCommentId: commentId }).where(and(
    eq(agentRuns.taskId, taskId), eq(agentRuns.agentUserId, agentUserId),
    inArray(agentRuns.status, [...AGENT_RUN_ACTIVE_STATUSES]), inArray(agentRuns.trigger, ['review', 'ci']),
  )).returning({ id: agentRuns.id });
  return taken.length > 0;
}

/** The run that wrote the comment as a person – an assistant turn, a personal automation's run – or null when they wrote it themselves. */
export async function originOfComment(commentId: string): Promise<string | null> {
  const { events } = schema;
  const [ev] = await getDb().db.select({ originRunId: events.originRunId }).from(events)
    .where(and(eq(events.type, 'comment.created'), eq(events.aggregateId, commentId))).limit(1);
  return ev?.originRunId ?? null;
}

/** The comment mentioned the agent, by somebody who may put work on it: the dispatcher started it for that. */
const mentionedToStart = (agentUserId: string) =>
  sql`exists (select 1 from ${schema.events} where ${schema.events.type} = 'comment.created' and ${schema.events.aggregateId} = ${comments.id} and ${schema.events.payload} -> 'agentMentions' @> ${JSON.stringify([agentUserId])}::jsonb)`;

/**
 * The comment a follow-up kept from starting the agent, answered once it has
 * ended. Only that one: any other written meanwhile was passed over on
 * purpose, and its run would have its writer's access to project secrets.
 * The agent must still be one the comment may start, as the dispatcher asks.
 */
async function answerWaitingComment(run: RunRow): Promise<void> {
  if (!run.waitingCommentId || !run.taskId || !run.projectId) return;
  const { db } = getDb();
  const { taskAssignees, taskStatuses, projects, projectMembers } = schema;
  const agent = run.agentUserId;
  const [comment] = await db.select({ id: comments.id, authorId: comments.authorId }).from(comments)
    .innerJoin(tasks, and(eq(tasks.id, comments.taskId), isNull(tasks.deletedAt)))
    .innerJoin(projects, and(eq(projects.id, tasks.projectId), isNull(projects.deletedAt)))
    .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, agent)))
    .innerJoin(agentProfiles, and(eq(agentProfiles.userId, agent), eq(agentProfiles.enabled, true)))
    .innerJoin(users, and(eq(users.id, agent), eq(users.isActive, true)))
    .leftJoin(taskStatuses, eq(taskStatuses.id, tasks.statusId))
    .where(and(
      eq(comments.id, run.waitingCommentId), isNull(comments.deletedAt), eq(tasks.id, run.taskId), eq(tasks.projectId, run.projectId),
      sql`coalesce(${taskStatuses.category}, '') not in ('done', 'canceled')`,
      or(
        sql`exists (select 1 from ${taskAssignees} where ${taskAssignees.taskId} = ${tasks.id} and ${taskAssignees.userId} = ${agent})`,
        mentionedToStart(agent),
      ),
    ));
  if (!comment?.authorId) return;
  const queued = await queueRun({
    agentUserId: agent, taskId: run.taskId, projectId: run.projectId, trigger: run.sessionId ? 'comment' : 'assigned', requestedBy: comment.authorId,
    commentId: comment.id, parentRunId: run.id, sessionId: run.sessionId, branch: run.branch, originRunId: await originOfComment(comment.id),
  });
  if (!queued) await passToFollowUp(run.taskId, agent, comment.id);
}

/**
 * Which agents' directories on tasks a worker may prune: the agent has no
 * active run on the task, and its last run there was queued, claimed and
 * finished before the cutoff. A pair with no runs at all (the task
 * or its runs are gone) may go. The worker checks the checkout for unpushed
 * work on its own.
 */
export async function prunableAgentDirs(dirs: { taskId: string; agentUserId: string }[], olderThan: Date): Promise<boolean[]> {
  if (!dirs.length) return [];
  const { db } = getDb();
  const taskIds = [...new Set(dirs.map((d) => d.taskId))];
  const rows = await db.select({
    taskId: agentRuns.taskId,
    agentUserId: agentRuns.agentUserId,
    last: sql<string>`max(greatest(${agentRuns.createdAt}, coalesce(${agentRuns.claimedAt}, ${agentRuns.createdAt}), coalesce(${agentRuns.finishedAt}, ${agentRuns.createdAt})))`,
    active: sql<boolean>`bool_or(${inArray(agentRuns.status, [...AGENT_RUN_ACTIVE_STATUSES])})`,
  }).from(agentRuns).where(inArray(agentRuns.taskId, taskIds)).groupBy(agentRuns.taskId, agentRuns.agentUserId);
  const byPair = new Map(rows.map((r) => [`${r.taskId}/${r.agentUserId}`, r]));
  return dirs.map((d) => {
    const row = byPair.get(`${d.taskId}/${d.agentUserId}`);
    if (!row) return true;
    return !row.active && new Date(row.last) < olderThan;
  });
}

/**
 * Facts learned while the run is in flight – the session id from the
 * runtime's init message and the branch after checkout – so a worker that
 * dies mid-run leaves a row the re-queued run can resume from; and the commit
 * about to be pushed, so the forge's delivery for it finds the run. A review
 * has no session to go on with: every attempt is a new one (R25).
 */
export async function recordRunProgress(runId: string, input: { sessionId?: string | null; branch?: string | null; headSha?: string | null }): Promise<void> {
  const { db } = getDb();
  const set: Parameters<ReturnType<typeof db.update<typeof agentRuns>>['set']>[0] = {};
  if (input.sessionId) set.sessionId = sql`case when ${agentRuns.subject} = 'pull_request' then null else ${input.sessionId} end`;
  if (input.branch) set.branch = input.branch;
  if (input.headSha) set.headSha = input.headSha;
  if (!Object.keys(set).length) return;
  // A dry run that starts afresh, not from its session, makes its calls again: those of the lost attempt go.
  if (input.sessionId) {
    await db.delete(schema.agentDryRunCalls).where(and(eq(schema.agentDryRunCalls.runId, runId),
      sql`exists (select 1 from ${agentRuns} where ${agentRuns.id} = ${runId} and ${agentRuns.dryRun} is not null and ${agentRuns.sessionId} is distinct from ${input.sessionId})`));
  }
  await db.update(agentRuns).set(set).where(eq(agentRuns.id, runId));
}

/**
 * Claim due runs for a worker (R14): queued rows, or waiting_quota rows whose
 * retry time has come, while the agent stays under its concurrency.
 */
export async function claimRuns(workerId: string, limit: number, subjects: readonly RunSubject[] = ['task']): Promise<RunRow[]> {
  const out: RunRow[] = [];
  if (!subjects.length) return out;
  // One claim per statement: the per-agent concurrency count must see the
  // previous claim, which a single multi-row UPDATE would not.
  for (let i = 0; i < limit; i++) {
    const [row] = await claimOne(workerId, subjects);
    if (!row) break;
    out.push(row);
  }
  return out;
}

async function claimOne(workerId: string, subjects: readonly RunSubject[]): Promise<RunRow[]> {
  const { db } = getDb();
  const rows = await db.execute(sql`
    with due as (
      select r.id
      from agent_runs r
      left join agent_profiles p on p.user_id = r.agent_user_id
      join users u on u.id = r.agent_user_id
      -- An agent's run needs its enabled profile; an assistant turn or a
      -- personal automation's run is a person's own, with no profile
      -- (assistant-hooks.ts isPersonRun).
      where (p.enabled or (p.user_id is null and r.subject in ('conversation', 'automation') and u.actor_type = 'user')) and u.is_active
        -- Only what this worker can run: one from before ORD-45 knows tasks alone.
        and r.subject in (${sql.join(subjects.map((s) => sql`${s}`), sql`, `)})
        -- A run queued before its project or task was deleted never starts.
        and not exists (select 1 from projects dp where dp.id = r.project_id and dp.deleted_at is not null)
        and not exists (select 1 from tasks dt where dt.id = r.task_id and dt.deleted_at is not null)
        and (
          (r.status = 'queued' and (r.next_attempt_at is null or r.next_attempt_at <= now()))
          or (r.status = 'waiting_quota' and r.next_attempt_at is not null and r.next_attempt_at <= now())
        )
        and (select count(*) from agent_runs a where a.agent_user_id = r.agent_user_id and a.status in ('claimed', 'running')) < coalesce(p.concurrency, ${ASSISTANT_TURNS_AT_ONCE})
      -- A conversation turn has a person waiting on it (R16): it goes before
      -- task and automation runs, which are oldest first.
      order by (r.subject = 'conversation') desc, r.created_at asc
      for update of r skip locked
      limit 1
    )
    update agent_runs as run
    set status = 'claimed', worker_id = ${workerId}, claimed_at = now(), attempts = run.attempts + 1, next_attempt_at = null
    from due
    where run.id = due.id
    returning run.*
  `) as unknown as Record<string, unknown>[];
  if (!rows.length) return [];
  const ids = rows.map((r) => String(r.id));
  return db.select().from(agentRuns).where(inArray(agentRuns.id, ids));
}

/**
 * Hand claimed runs back to the queue, as if they had never been claimed:
 * for a claim whose worker went away before it could receive them. Only
 * rows this worker still holds unstarted are touched.
 */
export async function unclaimRuns(workerId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const { db } = getDb();
  await db.update(agentRuns)
    .set({ status: 'queued', workerId: null, claimedAt: null, attempts: sql`greatest(${agentRuns.attempts} - 1, 0)` })
    .where(and(inArray(agentRuns.id, ids), eq(agentRuns.workerId, workerId), eq(agentRuns.status, 'claimed')));
  for (const id of ids) wakeRunWorkers(id);
}

/** How many assistant turns one person runs at once, across their conversations. */
const ASSISTANT_TURNS_AT_ONCE = 2;
/** An assistant turn's token lives this long at most (R18), revoked earlier at the turn's end. */
const ASSISTANT_TOKEN_MS = 15 * 60_000;

/**
 * What a turn of a conversation held in a messenger may read (plan
 * 2026-12-24-006, KD7), from the conversation and the setting as they are
 * now; null for every other run. It holds for the conversation wherever a
 * turn is started from: the session is one, so what a turn in the app read
 * would come out in the messenger.
 */
async function messengerRestriction(run: RunRow): Promise<{ amounts: boolean } | null> {
  if (run.subject !== 'conversation' || !run.conversationId) return null;
  const { db } = getDb();
  const [conv] = await db.select({ channel: schema.assistantConversations.channel }).from(schema.assistantConversations).where(eq(schema.assistantConversations.id, run.conversationId));
  if (!conv?.channel) return null;
  const [settings] = await db.select({ amounts: schema.assistantSettings.messengerAmounts }).from(schema.assistantSettings);
  return { amounts: settings?.amounts ?? false };
}

/**
 * Mint the per-run identity (R27, KTD4): scope = the agent's role at run
 * start, confirm policy = the profile's (KD5). An assistant turn's identity is
 * the person's own (KD3, R18): an "as you" token named "ordi assistant" that
 * asks before irreversible actions and lives 15 minutes. A personal
 * automation's run is an assistant turn of its owner (R33): the same token,
 * living as long as the automation lets the run go on. A turn held in a
 * messenger gets less than the person has (messengerRestriction).
 *
 * A dry run's token is marked as one, whoever it is: it reads and changes
 * nothing (core/auth.ts). It asks first too, whatever the agent's profile
 * says, which keeps it to ordi's MCP server.
 */
export async function startRun(runId: string): Promise<{ run: RunRow; token: string } | null> {
  const { db } = getDb();
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run) throw err.notFound('Run not found');
  // Cancelled while the worker was still preparing the checkout: stay cancelled.
  if (run.status !== 'claimed') return null;
  const [agent] = await db.select().from(users).where(eq(users.id, run.agentUserId));
  if (!agent) throw err.notFound('Agent not found');
  if (run.subject === 'pull_request') {
    // A review reaches nothing of ordi (R16), so it gets no token. The id
    // names this start all the same: the brief's block id is derived from it.
    await db.update(agentRuns).set({ status: 'running', startedAt: new Date(), tokenId: `none:${ulid()}` }).where(eq(agentRuns.id, runId));
    await recordRunEvent(runId, 'status', { status: 'running' });
    return { run: await loadRun(runId), token: '' };
  }
  // Asked for in a messenger by someone who may no longer ask there (KTD6 of plan 2026-12-24-006): it never starts.
  const refused = run.subject === 'conversation' ? await assistantHooks()?.startRefusal(run) : null;
  if (refused) {
    await finishRun(runId, { status: 'cancelled', error: refused });
    return null;
  }
  const messenger = await messengerRestriction(run);
  const role = await loadRolePermissions(agent.roleId);
  const scopes = messenger ? messengerScopes(role, messenger) : [...role];
  // "Ask before irreversible actions" (KD5): the run's destructive tool calls
  // wait for a person's approval. A missing profile asks too.
  const [profile] = await db.select({ confirmIrreversible: agentProfiles.confirmIrreversible }).from(agentProfiles).where(eq(agentProfiles.userId, agent.id));
  const raw = `ordi_${generateToken(24)}`;
  const tokenId = ulid();
  const dryRun = run.dryRun !== null;
  const assistant = isPersonRun(run, Boolean(profile)) && agent.actorType === 'user';
  const runMinutes = assistant && run.subject === 'automation' ? (await automationHooks()?.limits(run))?.maxRunMinutes ?? null : null;
  const tokenMs = runMinutes ? Math.max(ASSISTANT_TOKEN_MS, (runMinutes + 5) * 60_000) : ASSISTANT_TOKEN_MS;
  await db.insert(apiTokens).values(assistant
    ? {
      id: tokenId, userId: agent.id, name: ASSISTANT_CLIENT_LABEL, hash: sha256(raw), prefix: raw.slice(0, 12), scopes, readOnly: false,
      purpose: 'assistant', confirmPolicy: 'irreversible', dryRun, expiresAt: new Date(Date.now() + tokenMs), runId,
      restriction: messenger ? (messenger.amounts ? 'messenger' : 'messenger_no_amounts') : null,
    }
    : {
      id: tokenId, userId: agent.id, name: runTokenName(runId), hash: sha256(raw), prefix: raw.slice(0, 12), scopes, readOnly: false,
      purpose: 'run', confirmPolicy: !dryRun && profile?.confirmIrreversible === false ? 'none' : 'irreversible', dryRun, runId,
    });
  await db.update(agentRuns).set({ status: 'running', startedAt: new Date(), tokenId }).where(eq(agentRuns.id, runId));
  await recordRunEvent(runId, 'status', { status: 'running' });
  if (run.subject === 'task') await emit({
    type: 'agent.run_started', aggregateType: 'agent_run', aggregateId: runId,
    payload: { runId, taskId: run.taskId, projectId: run.projectId, agentUserId: run.agentUserId },
    actorId: run.agentUserId, actorType: 'agent',
  });
  const [after] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  return { run: after!, token: raw };
}

export async function revokeRunToken(run: Pick<RunRow, 'tokenId'>): Promise<void> {
  if (!run.tokenId) return;
  const { db } = getDb();
  await db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, run.tokenId));
}

/** Liveness for the worker: a running row nobody touched for a while belongs to a dead worker. */
export async function touchRun(runId: string): Promise<void> {
  const { db } = getDb();
  await db.update(agentRuns).set({ updatedAt: new Date() }).where(eq(agentRuns.id, runId));
}

export interface FinishRunInput {
  status: 'succeeded' | 'failed' | 'needs_input' | 'cancelled';
  summary?: string | null;
  /** An automation's run found nothing and changed nothing (its report says so, its log agrees). */
  nothingToReport?: boolean;
  error?: string | null;
  sessionId?: string | null;
  branch?: string | null;
  prUrl?: string | null;
  usage?: Partial<RuntimeUsage> & { credentialId?: string | null };
  /** A conversation's title from the cheap model, for the assistant (not stored on the run). */
  title?: string | null;
  /** For a follow-up on a pull request: ordi decided that it may not start, or a person cancelled it (ReviewHooks.endFollowUp). */
  stop?: FollowUpStop;
  byPerson?: boolean;
}

export async function finishRun(runId: string, input: FinishRunInput): Promise<RunRow> {
  const { db } = getDb();
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run) throw err.notFound('Run not found');
  // Once: what follows from its end is not repeated by a second report.
  const followUpEnds = isFollowUp(run) && (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(run.status);
  const close = async (tx: DbOrTx) => { await tx.update(agentRuns).set({
    status: input.status, summary: input.summary ?? run.summary, nothingToReport: input.nothingToReport ?? false, error: input.error ?? null,
    sessionId: run.subject === 'pull_request' ? null : input.sessionId ?? run.sessionId, branch: input.branch ?? run.branch, prUrl: input.prUrl ?? run.prUrl,
    usage: { ...(run.usage as Record<string, unknown>), ...(input.usage ?? {}) },
    finishedAt: new Date(),
  }).where(eq(agentRuns.id, runId)); };
  const reviews = followUpEnds ? reviewHooks() : null;
  if (reviews) await reviews.endFollowUp(run, { stop: input.stop, byPerson: input.byPerson }, close);
  else await close(db);
  await revokeRunToken(run);
  await recordRunEvent(runId, 'status', { status: input.status, error: input.error ?? null });
  // The agent's concurrency slot is free: a run waiting behind it can start.
  wakeRunWorkers(runId);
  // A task run's end is news on the task: its notifications and its activity.
  // A conversation's or an automation's is told by the assistant or the
  // automation itself.
  if (run.taskId) {
    await emit({
      type: input.status === 'needs_input' ? 'agent.needs_input' : 'agent.run_finished',
      aggregateType: 'agent_run', aggregateId: runId,
      payload: {
        runId, taskId: run.taskId, projectId: run.projectId, agentUserId: run.agentUserId, status: input.status,
        // Whoever sent a follow-up hears how it ended, as whoever assigned or commented does.
        requestedBy: run.requestedBy ?? run.sentBy, prUrl: input.prUrl ?? run.prUrl, error: input.error ?? null, summary: input.summary ?? null,
      },
      actorId: run.agentUserId, actorType: 'agent',
    });
    await writeActivity(db, {
      entityType: 'task', entityId: run.taskId, action: `agent_run_${input.status}`,
      actorId: run.agentUserId, actorType: 'agent', diff: { runId, prUrl: input.prUrl ?? null, error: input.error ?? null },
    });
  }
  const [after] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  // An assistant turn's end is the conversation's news: its answer, and the next queued message.
  if (after!.subject === 'conversation') {
    const hooks = assistantHooks();
    if (hooks) await hooks.finished(after!, { title: input.title ?? null }).catch((e) => logger.warn({ err: e, runId }, 'assistant turn end not recorded'));
  }
  // An automation's: its card's last run, and the report in its owner's Inbox.
  if (after!.subject === 'automation') {
    await automationHooks()?.finished(after!).catch((e) => logger.warn({ err: e, runId }, 'automation run end not recorded'));
  }
  // A review's: posted, its comparison queued, its task told.
  if (after!.subject === 'pull_request') {
    await reviewHooks()?.finished(after!).catch((e) => logger.warn({ err: e, runId }, 'review run end not settled'));
  }
  if (followUpEnds) await answerWaitingComment(after!).catch((e) => logger.warn({ err: e, runId }, 'the comment that waited for a follow-up was not answered'));
  return after!;
}

/**
 * The soonest a parked run comes due again: its worker still cleans up after
 * it, and the same run claimed again meanwhile would start beside that.
 */
const MIN_PARK_MS = 5_000;

/** R32: park the run until the provider's window resets; the claim query resumes it. */
export async function parkRunForQuota(runId: string, requestedRetryAt: Date, reason: string, progress: { sessionId?: string | null; branch?: string | null; usage?: Record<string, unknown> } = {}): Promise<void> {
  const retryAt = new Date(Math.max(requestedRetryAt.getTime(), Date.now() + MIN_PARK_MS));
  const { db } = getDb();
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run) return;
  await revokeRunToken(run);
  await db.update(agentRuns).set({
    status: 'waiting_quota', nextAttemptAt: retryAt, error: reason, tokenId: null, workerId: null,
    sessionId: run.subject === 'pull_request' ? null : progress.sessionId ?? run.sessionId, branch: progress.branch ?? run.branch,
    ...(progress.usage ? { usage: progress.usage } : {}),
  }).where(eq(agentRuns.id, runId));
  await recordRunEvent(runId, 'status', { status: 'waiting_quota', retryAt: retryAt.toISOString(), reason });
  // Its slot is free; the run itself falls due by the clock, which a claim's recheck sees.
  wakeRunWorkers(runId);
}

/** Re-queue a run whose worker vanished (claimed/running rows nobody touched). */
export async function requeueStaleRuns(staleBefore: Date): Promise<number> {
  const { db } = getDb();
  const rows = await db.select().from(agentRuns)
    .where(and(inArray(agentRuns.status, ['claimed', 'running']), sql`${agentRuns.updatedAt} < ${staleBefore.toISOString()}::timestamptz`));
  for (const run of rows) {
    await revokeRunToken(run);
    // A review's lost attempt cost something, and the next one gets what is left (R38).
    const usage = run.subject === 'pull_request' && run.status === 'running' ? addUsage(run.usage, await estimatedUsage(run, run.updatedAt)) : null;
    if (run.attempts >= 3) {
      await finishRun(run.id, { status: 'failed', error: 'The worker running this run stopped responding', ...(usage ? { usage } : {}) });
    } else {
      await db.update(agentRuns).set({ status: 'queued', workerId: null, tokenId: null, claimedAt: null, startedAt: null, ...(usage ? { usage } : {}) })
        .where(eq(agentRuns.id, run.id));
      await recordRunEvent(run.id, 'status', { status: 'queued', reason: 'worker lost' });
      wakeRunWorkers(run.id);
    }
  }
  return rows.length;
}

// ── Read side ──

export async function loadRun(id: string): Promise<RunRow> {
  const { db } = getDb();
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, id));
  if (!row) throw err.notFound('Run not found');
  return row;
}

/**
 * The project a run is read and managed through: a task's, or the one that
 * reviews the pull request. A conversation's or an automation's run is not
 * reachable from these routes (the assistant and automations bring their
 * own, scoped to their owner).
 */
function runProjectId(run: RunRow): string {
  if (!run.projectId || (run.subject !== 'task' && run.subject !== 'pull_request')) throw err.notFound('Run not found');
  return run.projectId;
}

export async function listRuns(actor: Actor, filter: { taskId?: string; agentUserId?: string; status?: string; limit: number }): Promise<RunView[]> {
  const { db } = getDb();
  const conds = [] as ReturnType<typeof eq>[];
  if (filter.taskId) {
    const [task] = await db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, filter.taskId));
    if (!task) throw err.notFound('Task not found');
    await assertProject(actor, task.projectId, 'viewer');
    conds.push(eq(agentRuns.taskId, filter.taskId));
  } else if (!actor.access.permissions.has('agents.manage')) {
    throw err.forbidden('Listing runs across tasks needs agents.manage', 'agents.manage');
  } else {
    // agents.manage runs the agents, not every project: the list holds runs of
    // the projects the actor can open, as each run read (getRun) does – a run
    // names its task and its project. An agent holding agents.manage reaches
    // only its own projects through the same rule (membershipOnlyProjects).
    const ids = await accessibleProjectIds(actor);
    conds.push(ids.length ? inArray(agentRuns.projectId, ids) : sql`false`);
  }
  if (filter.agentUserId) conds.push(eq(agentRuns.agentUserId, filter.agentUserId));
  if (filter.status) conds.push(eq(agentRuns.status, filter.status));
  const rows = await db.select({ run: agentRuns, agentName: users.name }).from(agentRuns)
    .leftJoin(users, eq(users.id, agentRuns.agentUserId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(agentRuns.createdAt)).limit(filter.limit);
  return rows.map((r) => toView({ ...r.run, agentName: r.agentName }));
}

export async function getRun(actor: Actor, id: string): Promise<RunView & { events: Awaited<ReturnType<typeof listRunEvents>> }> {
  const { db } = getDb();
  const run = await loadRun(id);
  await assertProject(actor, runProjectId(run), 'viewer');
  const [agent] = await db.select({ name: users.name }).from(users).where(eq(users.id, run.agentUserId));
  return { ...toView({ ...run, agentName: agent?.name }), events: await listRunEvents(id) };
}

export async function getRunEvents(actor: Actor, id: string, afterSeq: number) {
  const run = await loadRun(id);
  await assertProject(actor, runProjectId(run), 'viewer');
  return listRunEvents(id, afterSeq);
}

/** R50: cancel needs task write on the project or agents.manage; never an agent's own run token. */
async function assertRunWrite(actor: Actor, run: RunRow): Promise<void> {
  if (actor.actorType === 'agent') throw err.forbidden('Agents cannot manage runs');
  const projectId = runProjectId(run);
  if (actor.access.permissions.has('agents.manage')) {
    await assertProject(actor, projectId, 'viewer');
    return;
  }
  await assertProject(actor, projectId, 'member');
}

export async function cancelRun(actor: Actor, id: string): Promise<RunView> {
  const run = await loadRun(id);
  await assertRunWrite(actor, run);
  if (!(AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(run.status)) throw err.domain('The run is not active');
  const { db } = getDb();
  if (run.status === 'running') {
    // The worker polls for this and aborts; finalization happens there.
    await db.update(agentRuns).set({ error: 'cancel requested' }).where(eq(agentRuns.id, id));
    await recordRunEvent(id, 'status', { status: 'cancel_requested', by: actor.userId });
    return toView((await loadRun(id)));
  }
  await revokeRunToken(run);
  await finishRun(id, { status: 'cancelled', error: 'cancelled', byPerson: true });
  return toView(await loadRun(id));
}

export async function retryRun(actor: Actor, id: string): Promise<RunView> {
  const run = await loadRun(id);
  await assertRunWrite(actor, run);
  if ((AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(run.status)) throw err.domain('The run is still active');
  const projectId = runProjectId(run);
  if (run.subject === 'pull_request') {
    // A review is not run twice: the pull request is reviewed again, as it is now.
    const hooks = reviewHooks();
    if (!hooks) throw err.domain('Reviews are not available');
    return toView(await loadRun(await hooks.retry(actor, run)));
  }
  if (isFollowUp(run)) {
    // Again by hand is the same as sent by hand: with what is open now, and still nobody's access (R28, R30).
    const hooks = reviewHooks();
    if (!hooks) throw err.domain('Reviews are not available');
    return toView(await loadRun(await hooks.retryFollowUp(actor, run)));
  }
  const taskId = run.taskId!;
  const { db } = getDb();
  const [member] = await db.select({ userId: schema.projectMembers.userId }).from(schema.projectMembers)
    .where(and(eq(schema.projectMembers.projectId, projectId), eq(schema.projectMembers.userId, run.agentUserId)));
  if (!member) throw err.domain('The agent is no longer a member of this project; add it back under project members to retry');
  // A retry spends another run, so it is held to the agent's assign policy
  // (R49) whether or not the agent is on the task – the same rule as
  // assigning or mentioning it. Cancelling stays open to project writers.
  const project = await assertProject(actor, projectId, 'viewer');
  await assertCanAssignAgents(actor, projectId, [run.agentUserId], effectiveProjectRole(actor, project));
  const newId = await queueRun({
    agentUserId: run.agentUserId, taskId, projectId, trigger: 'retry',
    requestedBy: actor.userId, parentRunId: run.id, sessionId: run.sessionId, branch: run.branch, actorType: actor.actorType,
  });
  if (!newId) throw err.domain('The task already has an active run');
  return toView(await loadRun(newId));
}

/**
 * Stop every active run of a project that is being deleted. A run the worker
 * has not started is finished as cancelled; a running one gets the same cancel
 * request a person's Cancel sends, and the worker aborts it.
 */
export async function cancelProjectRuns(projectId: string): Promise<void> {
  const { db } = getDb();
  const active = await db.select().from(agentRuns).where(and(
    eq(agentRuns.projectId, projectId),
    inArray(agentRuns.status, [...AGENT_RUN_ACTIVE_STATUSES]),
  ));
  for (const run of active) {
    if (run.status === 'running') {
      await db.update(agentRuns).set({ error: 'cancel requested' }).where(eq(agentRuns.id, run.id));
      await recordRunEvent(run.id, 'status', { status: 'cancel_requested', reason: 'project deleted' });
      continue;
    }
    await finishRun(run.id, { status: 'cancelled', error: 'project deleted' });
  }
}

/** Is a cancel pending for a running run? Polled by the worker. */
export async function cancelRequested(runId: string): Promise<boolean> {
  const { db } = getDb();
  const [row] = await db.select({ status: agentRuns.status, error: agentRuns.error }).from(agentRuns).where(eq(agentRuns.id, runId));
  return !row || row.status === 'cancelled' || row.error === 'cancel requested';
}

/**
 * Follow-up coalescing (R13, R30): after a run ends, a human comment written
 * while it ran becomes the next run's prompt.
 */
export async function newestHumanCommentSince(
  taskId: string,
  since: Date | null,
  agentUserId: string,
  /**
   * startingMentionsOnly: count only a comment that mentioned the agent and
   * whose author may put work on it – the ones the dispatcher would have
   * started it for (agentMentions on comment.created). For an agent that is
   * not assigned to the task, any other comment is not addressed to it.
   */
  opts: { startingMentionsOnly?: boolean } = {},
) {
  const { db } = getDb();
  const startingMention = opts.startingMentionsOnly
    ? mentionedToStart(agentUserId)
    : sql`true`;
  // Other agents' comments do not count either: two agents on one task would
  // otherwise answer each other without end.
  const rows = await db.select({ id: comments.id, authorId: comments.authorId, createdAt: comments.createdAt, authorType: users.actorType })
    .from(comments).leftJoin(users, eq(users.id, comments.authorId))
    .where(and(eq(comments.taskId, taskId), sql`${comments.deletedAt} is null`, since ? sql`${comments.createdAt} > ${since.toISOString()}::timestamptz` : sql`true`, startingMention))
    .orderBy(desc(comments.createdAt)).limit(5);
  return rows.find((r) => r.authorId && r.authorId !== agentUserId && r.authorType !== 'agent') ?? null;
}
