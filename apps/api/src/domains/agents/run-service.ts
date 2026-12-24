/**
 * The platform's side of a run (plan 2026-09-05-001, R14, R16, R26-R35):
 * everything a worker needs that lives in the database or behind a secret.
 * Claiming, the bundle of facts and credentials a run starts from, the run
 * token and the brief, the event log, and what a finished run means for the
 * task - the comment, the status move, the follow-up.
 *
 * `localRunBackend` is this module as a RunBackend for the worker inside the
 * API process; the worker routes expose the same functions over HTTP for a
 * worker process that has no database.
 */
import { getDb, schema, eq, and, ne, sql } from '@ordi/db';
import { AGENT_RUN_ACTIVE_STATUSES, docToText, textToDoc } from '@ordi/shared';
import { env } from '../../env';
import { hmacSha256, keyring } from '../../lib/crypto';
import { err } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { broadcaster } from '../../core/events';
import type { Actor } from '../../context';
import { buildAccessContext } from '../../core/access';
import { loadRolePermissions } from '../../core/rbac';
import { loadRuntimeCredential, resolveCredentialChain, saveRotatedCredential } from './credentials';
import { secretValues } from './connectors';
import { closeRunConnections } from './gateway';
import { buildRulesOfEngagement, buildTaskBrief, type FollowUpBrief, type PromptContext } from './prompt';
import { resolveRepository } from './repository';
import { forgetRunScope, forgetRunSecrets, recordRunEvent, registerRunScope, registerRunSecrets, registeredRunSecrets, runBriefNonces, runCalledWriteTool, scrub, sessionBriefNonces } from './run-events';
import { agentSecretPlan, resolveRunSecrets } from '../secrets/service';
import { redactPastedSecrets } from './pasted-secrets';
import {
  cancelRequested, claimRuns, finishRun, isFollowUp, loadRun, newestHumanCommentSince, parkRunForQuota, passToFollowUp, prunableAgentDirs, queueRun,
  originOfComment, recordRunProgress, requeueStaleRuns, revokeRunToken, RUN_QUEUED_WAKE, startRun, touchRun, unclaimRuns, type RunRow,
} from './runs';
import type {
  ClaimedRun, ClaimOptions, ParkInput, RunBackend, RunBundle, RunReport, RunStart, RunSubject, StartInput, WorkerInfo,
} from './run-backend';
import type { RepoBinding } from './workspace';
import * as tasksSvc from '../projects/service';
import { isReviewStatus } from '../projects/status-names';
import { withRunOrigin } from '../../core/request-client';
import { assistantHooks, isAssistantTurn, isPersonRun } from './assistant-hooks';
import { automationHooks } from './automation-hooks';
import { ReviewRunEnded, reviewHooks } from './review-hooks';
import { estimatedUsage, reviewAllowance } from './review-spend';
import { addUsage, NOTHING_LEFT_USD } from './runtime/usage';
import type { RuntimeUsage } from './runtime/types';

const { agentProfiles, agentWorkers, users, tasks, projects, taskStatuses, agentConnectors, mcpConnectors, comments, gitPullRequests } = schema;

const HEARTBEAT_MS = 15_000;
const STALE_RUN_MS = 3 * 60_000;
const QUOTA_RETRY_DEFAULT_MS = 30 * 60_000;

// ── Workers ──

export async function heartbeat(info: WorkerInfo): Promise<void> {
  const { db } = getDb();
  // Rows are keyed by host:pid; a restarted process leaves its old row behind.
  await db.delete(agentWorkers).where(sql`${agentWorkers.lastSeenAt} < now() - interval '10 minutes'`);
  await db.insert(agentWorkers).values({
    id: info.workerId, concurrency: info.concurrency, running: info.running, runtimeAvailable: info.runtimeAvailable, appVersion: info.version,
  }).onConflictDoUpdate({
    target: agentWorkers.id,
    set: { lastSeenAt: new Date(), running: info.running, concurrency: info.concurrency, runtimeAvailable: info.runtimeAvailable, appVersion: info.version },
  });
}

/** Workers not seen for a while are dropped from the status list. */
export async function listWorkers() {
  const { db } = getDb();
  const rows = await db.select().from(agentWorkers);
  const cutoff = Date.now() - 2 * HEARTBEAT_MS - 5_000;
  return rows.map((w) => ({
    id: w.id, startedAt: w.startedAt.toISOString(), lastSeenAt: w.lastSeenAt.toISOString(),
    concurrency: w.concurrency, running: w.running, runtimeAvailable: w.runtimeAvailable, version: w.appVersion,
    online: w.lastSeenAt.getTime() >= cutoff,
  }));
}

// ── Actors and statuses ──

/**
 * An Actor for a user row, so the platform can comment and move status
 * through the services as the agent. The actor type comes from the row: an
 * agent user acts as 'agent' (which the services and consumers treat
 * differently from a person), anyone else as 'user'.
 */
export async function agentActor(userId: string): Promise<Actor> {
  const { db } = getDb();
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new Error('Agent user not found');
  const permissions = await loadRolePermissions(user.roleId);
  const access = await buildAccessContext(user.id, permissions, false, user.actorType);
  return {
    userId: user.id, actorType: user.actorType === 'agent' ? 'agent' : 'user', roleId: user.roleId, roleName: '', email: user.email, name: user.name,
    locale: user.locale, timezone: user.timezone, readOnly: false, tokenScopes: null, access,
  };
}

/**
 * KTD8: where a finished task lands. ordi has no "in_review" status category
 * (statuses are backlog/todo/in_progress/done/canceled), so "in_review" means
 * the project's review status by name, else the last in-progress status, else
 * nothing – the task then keeps its status and the comment says so.
 */
export async function completionStatus(projectId: string, category: string): Promise<{ id: string; name: string } | null> {
  const { db } = getDb();
  const rows = await db.select({ id: taskStatuses.id, name: taskStatuses.name, category: taskStatuses.category, position: taskStatuses.position })
    .from(taskStatuses).where(eq(taskStatuses.projectId, projectId)).orderBy(taskStatuses.position);
  if (category === 'in_review') {
    const byName = rows.find((s) => s.category !== 'done' && s.category !== 'canceled' && isReviewStatus(s.name));
    if (byName) return byName;
    const inProgress = rows.filter((s) => s.category === 'in_progress');
    return inProgress.length ? inProgress[inProgress.length - 1]! : null;
  }
  return rows.find((s) => s.category === category) ?? null;
}

/** A platform comment on the task, addressed to the person the run answers to when there is one. */
async function postComment(actor: Actor, taskId: string, text: string, mention: Requester | null = null): Promise<void> {
  const mentions = mention ? [{ id: mention.id, label: mention.name }] : [];
  await tasksSvc.addComment(actor, taskId, { body: textToDoc(text, { mentions }), mentions: mentions.map((m) => m.id) });
}

export interface Requester { id: string; name: string }

/** Whose run it is to answer for: a follow-up on a review names its sender apart, since it has none of their access. */
const answersTo = (run: Pick<RunRow, 'requestedBy' | 'sentBy'>): string | null => run.requestedBy ?? run.sentBy;

/** The person a run answers to: the follow-up's author, or whoever assigned or retried. Another agent is nobody to answer. */
async function requesterOf(userId: string | null): Promise<Requester | null> {
  if (!userId) return null;
  const { db } = getDb();
  const [u] = await db.select({ id: users.id, name: users.name, actorType: users.actorType }).from(users).where(eq(users.id, userId));
  return u && u.actorType !== 'agent' ? { id: u.id, name: u.name } : null;
}

/**
 * Did the agent comment on the task itself during this run? Then its closing
 * comment is the report, and the platform's copy of the summary would only
 * say the same thing twice (in the brief's language, not the thread's).
 */
async function agentCommentedSince(taskId: string, agentUserId: string, since: Date): Promise<boolean> {
  const { db } = getDb();
  const [row] = await db.select({ id: comments.id }).from(comments)
    .where(and(eq(comments.taskId, taskId), eq(comments.authorId, agentUserId), sql`${comments.deletedAt} is null`, sql`${comments.createdAt} >= ${since.toISOString()}::timestamptz`))
    .limit(1);
  return Boolean(row);
}

// ── The run, from the worker's side ──

export function toClaimedRun(row: RunRow): ClaimedRun {
  return {
    id: row.id, subject: row.subject as RunSubject, taskId: row.taskId, projectId: row.projectId,
    conversationId: row.conversationId, automationId: row.automationId, eventId: row.eventId,
    pullRequestId: row.pullRequestId, reviewId: row.reviewId, agentUserId: row.agentUserId, trigger: row.trigger,
    // A review never goes on with a session: what an earlier attempt was told may not be this one's to know (R25).
    sessionId: row.subject === 'pull_request' ? null : row.sessionId, branch: row.branch, prUrl: row.prUrl, commentId: row.commentId,
  };
}

type ProfileRow = typeof agentProfiles.$inferSelect;

interface AgentSetup {
  run: RunRow;
  profile: ProfileRow;
  agent: typeof users.$inferSelect;
  connectors: { id: string; slug: string; secrets: string | null; status: string }[];
}

interface RunSetup extends AgentSetup {
  task: typeof tasks.$inferSelect;
  project: typeof projects.$inferSelect;
}

/**
 * A person's own run's profile: the person has none, so its limits are the
 * assistant's (assistant-hooks.ts) or, for a personal automation, the
 * automation's (automation-hooks.ts), and its credentials the workspace
 * chain (R23) – no override of a profile's.
 */
async function personProfile(run: RunRow, userId: string): Promise<ProfileRow | null> {
  let limits: { model: string | null; maxTurns: number; maxRunMinutes: number } | null = null;
  if (run.subject === 'automation') {
    const own = await automationHooks()?.limits(run);
    limits = own ? { model: null, ...own } : null;
  } else {
    limits = assistantHooks()?.profile() ?? null;
  }
  if (!limits) return null;
  const now = new Date();
  return {
    userId, runtime: 'claude_code', model: limits.model, instructions: '', completionCategory: 'in_review', assignPolicy: 'agents_managers',
    maxRunMinutes: limits.maxRunMinutes, maxTurns: limits.maxTurns, maxBudgetUsd: null, concurrency: 1,
    credentialId: null, fallbackCredentialId: null, enabled: true, confirmIrreversible: true,
    createdBy: null, createdAt: now, updatedAt: now, version: 1,
  };
}

/** What every run starts from, whatever it belongs to: the agent, its profile and its connectors. */
async function loadAgentSetup(run: RunRow): Promise<AgentSetup | null> {
  const { db } = getDb();
  const [found] = await db.select().from(agentProfiles).where(eq(agentProfiles.userId, run.agentUserId));
  const [agent] = await db.select().from(users).where(eq(users.id, run.agentUserId));
  if (!agent) return null;
  // The ordi assistant: the person's own turn, with no connectors of an agent's.
  if (!found && isPersonRun(run, false) && agent.actorType === 'user') {
    const profile = await personProfile(run, agent.id);
    return profile ? { run, profile, agent, connectors: [] } : null;
  }
  if (!found) return null;
  // A team automation runs as its agent, within the automation's limits (R29).
  const limits = run.subject === 'automation' ? await automationHooks()?.limits(run) : null;
  const profile = limits ? { ...found, maxTurns: limits.maxTurns, maxRunMinutes: limits.maxRunMinutes } : found;
  const grants = await db.select({ id: mcpConnectors.id, slug: mcpConnectors.slug, secrets: mcpConnectors.secrets, status: mcpConnectors.status })
    .from(agentConnectors).innerJoin(mcpConnectors, eq(mcpConnectors.id, agentConnectors.connectorId))
    .where(eq(agentConnectors.agentUserId, run.agentUserId));
  return { run, profile, agent, connectors: grants.filter((g) => g.status === 'active') };
}

/** A task run's setup: the agent's, and the task and project it works in. */
async function loadSetup(run: RunRow): Promise<RunSetup> {
  const { db } = getDb();
  if (!run.taskId || !run.projectId) throw new Error('Run setup is incomplete (the run belongs to no task)');
  const base = await loadAgentSetup(run);
  const [task] = await db.select().from(tasks).where(eq(tasks.id, run.taskId));
  const [project] = await db.select().from(projects).where(eq(projects.id, run.projectId));
  if (!base || !task || !project) throw new Error('Run setup is incomplete (agent, task or project missing)');
  // Deleted after the run was claimed: no credentials or repo token for it.
  if (task.deletedAt || project.deletedAt) throw new Error('Run setup is incomplete (task or project deleted)');
  // Removed from the project after the run was queued (or queued before agents
  // were held to their memberships): it gets neither the brief nor the repo.
  const [member] = await db.select({ userId: schema.projectMembers.userId }).from(schema.projectMembers)
    .where(and(eq(schema.projectMembers.projectId, run.projectId), eq(schema.projectMembers.userId, run.agentUserId)));
  if (!member) throw new Error('The agent is no longer a member of this project – add it back under project members to run it here');
  return { ...base, task, project };
}

/** The credential chain of a profile, decrypted for one run. */
async function runCredentials(profile: typeof agentProfiles.$inferSelect): Promise<RunBundle['credentials']> {
  const credentials: RunBundle['credentials'] = [];
  for (const id of await resolveCredentialChain(profile)) {
    const cred = await loadRuntimeCredential(id);
    if (cred) credentials.push({ id, kind: cred.kind, secret: cred.secret, provider: cred.provider, baseUrl: cred.baseUrl ?? null });
  }
  return credentials;
}

function bundleProfile(profile: typeof agentProfiles.$inferSelect): RunBundle['profile'] {
  return {
    model: profile.model, maxTurns: profile.maxTurns, maxRunMinutes: profile.maxRunMinutes,
    maxBudgetUsd: profile.maxBudgetUsd != null ? Number(profile.maxBudgetUsd) : null,
    completionCategory: profile.completionCategory, instructions: profile.instructions,
  };
}

/**
 * Secrets handed to a run at `prepare`, kept until `start` registers them
 * for scrubbing together with the run token. Per process: the replica that
 * prepared the run is the one that starts it.
 */
const secretsPending = new Map<string, string[]>();

/** The longest a claim waits for a run to be queued: below the proxies' and the worker's request timeouts. */
export const MAX_CLAIM_WAIT_SECONDS = 30;
/**
 * While a claim waits, the queue is read again this often: a run queued on
 * another API replica wakes no one here (the broadcaster is per process), and
 * a parked run falls due by the clock. Across replicas this is the bound on
 * how late a queued run is picked up.
 */
const CLAIM_RECHECK_MS = 5_000;

/**
 * Due runs for a worker. With `waitSeconds` and nothing due, the claim waits
 * for a run to be queued (plan 2026-11-28-001, KTD9): `queueRun` wakes it
 * through the broadcaster, so a conversation turn starts at once. A caller
 * that goes away meanwhile (`signal`) claims nothing: what was claimed for it
 * as it hung up goes back to the queue. `subjects` are what the worker can
 * run; a worker from before ORD-45 sends none and gets task runs only.
 */
export async function claim(workerId: string, limit: number, opts: ClaimOptions = {}): Promise<ClaimedRun[]> {
  await requeueStaleRuns(new Date(Date.now() - STALE_RUN_MS)).catch((e) => logger.warn({ err: e }, 'stale run sweep failed'));
  const deadline = Date.now() + Math.min(Math.max(opts.waitSeconds ?? 0, 0), MAX_CLAIM_WAIT_SECONDS) * 1000;
  // Listening before the first read: a run queued between that read and the
  // wait still wakes it.
  let woken = false;
  let wake: (() => void) | null = null;
  const unsubscribe = broadcaster.subscribe((msg) => {
    if (msg.event !== RUN_QUEUED_WAKE) return;
    woken = true;
    wake?.();
  });
  const onAbort = () => wake?.();
  opts.signal?.addEventListener('abort', onAbort);
  try {
    for (;;) {
      if (opts.signal?.aborted) return [];
      woken = false;
      const rows = await claimRuns(workerId, limit, opts.subjects ?? ['task']);
      if (opts.signal?.aborted) {
        await unclaimRuns(workerId, rows.map((r) => r.id));
        return [];
      }
      const left = deadline - Date.now();
      if (rows.length || left <= 0) return rows.map(toClaimedRun);
      if (!woken && !opts.signal?.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(left, CLAIM_RECHECK_MS));
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = null;
      }
    }
  } finally {
    unsubscribe();
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export function prepare(runId: string): Promise<RunBundle> {
  return withRunOrigin(runId, () => prepareRun(runId));
}

async function prepareRun(runId: string): Promise<RunBundle> {
  const run = await loadRun(runId);
  if (run.subject === 'pull_request') return prepareReviewRun(run);
  if (run.subject !== 'task') return prepareSubjectRun(run);
  const followUp = isFollowUp(run) ? await followUpWork(run) : null;
  const setup = await loadSetup(run);
  const { profile, agent, task, project } = setup;
  registerRunScope(runId, { projectId: project.id, taskId: task.id });

  const credentials = await runCredentials(profile);
  const repo = followUp?.repo ?? await resolveRepository(project.id);
  const projectSecrets = await resolveRunSecrets(
    { id: run.id, projectId: project.id, agentUserId: run.agentUserId, taskId: task.id, requestedBy: run.requestedBy }, { record: true },
  );
  secretsPending.set(runId, [
    ...credentials.map((c) => c.secret),
    repo?.token ?? '',
    ...setup.connectors.flatMap((c) => secretValues(c)),
    ...projectSecrets.vars.map((v) => v.value),
  ]);
  // Names only: which secrets this run has, and which it does not and why.
  // The run log is read by everyone on the project: restricted secrets are counted, not named.
  if (projectSecrets.used.length || projectSecrets.usedRestricted) {
    const names = [...projectSecrets.used, ...(projectSecrets.usedRestricted ? [`${projectSecrets.usedRestricted} restricted`] : [])];
    await recordRunEvent(runId, 'log', { message: `Project secrets in the environment: ${names.join(', ')}` });
  }
  for (const s of projectSecrets.skipped) {
    await recordRunEvent(runId, 'log', { message: `Project secret ${s.name} left out: ${s.reason}` });
  }
  if (projectSecrets.withheld) {
    await recordRunEvent(runId, 'log', { message: `${projectSecrets.withheld} restricted project secret(s) left out: ${run.requestedBy ? 'the person who started the run cannot open them' : 'the run carries nobody\'s access'}` });
  }
  if (projectSecrets.unavailable) {
    await recordRunEvent(runId, 'log', { message: `${projectSecrets.unavailable} restricted project secret(s) left out: their provider could not supply them` });
  }

  return {
    run: toClaimedRun(run),
    subject: 'task',
    runtime: profile.runtime as 'claude_code' | 'codex',
    profile: bundleProfile(profile),
    agent: { id: agent.id, name: agent.name, email: agent.email },
    // The description serves only the branch-name model: it leaves the API
    // without pasted secrets (the worker redacts the title and again the description).
    task: { id: task.id, number: task.number, title: task.title, description: redactPastedSecrets(docToText(task.description)) },
    project: { id: project.id, key: project.key, name: project.name },
    connectors: setup.connectors.map((c) => c.slug),
    credentials,
    secrets: projectSecrets.vars.map((v) => ({ ...v, mark: secretMark(v.value) })),
    repo,
    forgeBranch: followUp?.branch ?? null,
    taskUrl: `${env.appUrl.replace(/\/$/, '')}/projects/${project.id}/tasks/${task.id}`,
    otherAgentsOnTask: await otherAgentsOnTask(task.id, run.agentUserId),
  };
}

/** Tells one secret value from another where neither may be written: keyed, so it cannot be guessed back. */
const secretMark = (value: string): string => hmacSha256(keyring().current.key.toString('hex'), `run-secret:${value}`);

/** Where a follow-up works. When it may not run any more it is ended here, and the worker told so. */
async function followUpWork(run: RunRow): Promise<{ repo: RepoBinding; branch: string }> {
  try {
    return await reviewHooks()!.prepareFollowUp(run);
  } catch (e) {
    if (!(e instanceof ReviewRunEnded)) throw e;
    await endFollowUp(run, e);
    throw err.domain(e.message);
  }
}

/** A follow-up that may not start: finishRun settles its round, its review and the comment that waited for it. */
async function endFollowUp(run: RunRow, ended: ReviewRunEnded): Promise<void> {
  await finishRun(run.id, { status: ended.status, error: ended.message, stop: ended.stop });
  await release(run.id);
}

/**
 * True when another agent has a run on the task, at any status: its branch
 * may already be on origin, or it may be about to choose one. Every run row
 * exists from the moment it is queued, so of two agents queued on one task
 * at least the one prepared second sees the other.
 */
async function otherAgentsOnTask(taskId: string, agentUserId: string): Promise<boolean> {
  const { db } = getDb();
  const [other] = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
    .where(and(eq(schema.agentRuns.taskId, taskId), ne(schema.agentRuns.agentUserId, agentUserId))).limit(1);
  return Boolean(other);
}

/**
 * A conversation's or an automation's run (plan 2026-11-28-001, R12, R13):
 * the agent's credentials and connectors, and nothing of a project – no
 * repository, no project secrets, no task.
 */
async function prepareSubjectRun(run: RunRow): Promise<RunBundle> {
  const setup = await loadAgentSetup(run);
  if (!setup) throw new Error('Run setup is incomplete (agent missing)');
  const { profile, agent } = setup;
  registerRunScope(run.id, { projectId: null, taskId: null, userId: run.subject === 'conversation' ? run.requestedBy : null });
  // The assistant runs Claude Code: a Codex credential in the chain is not one it can use.
  const assistant = agent.actorType === 'user' && isPersonRun(run, false);
  const credentials = (await runCredentials(profile)).filter((c) => !assistant || c.provider === 'anthropic');
  secretsPending.set(run.id, [...credentials.map((c) => c.secret), ...setup.connectors.flatMap((c) => secretValues(c))]);
  return {
    run: toClaimedRun(run),
    subject: run.subject as RunSubject,
    runtime: profile.runtime as 'claude_code' | 'codex',
    profile: bundleProfile(profile),
    agent: { id: agent.id, name: agent.name, email: agent.email },
    task: null,
    project: null,
    connectors: setup.connectors.map((c) => c.slug),
    credentials,
    secrets: [],
    repo: null,
    taskUrl: '',
  };
}

/**
 * A review's run (plan 2026-12-24-001, R14-R16): the pull request's head
 * commit, a token that can only read where the forge can make one, and the
 * Claude credential. No connector, no project secret, and none is named.
 */
async function prepareReviewRun(run: RunRow): Promise<RunBundle> {
  const hooks = reviewHooks();
  const setup = await loadAgentSetup(run);
  if (!hooks || !setup || !run.projectId) throw new Error('Run setup is incomplete (agent or review missing)');
  const { profile, agent } = setup;
  registerRunScope(run.id, { projectId: run.projectId, taskId: null, review: true });
  const [project] = await getDb().db.select({ id: projects.id, key: projects.key, name: projects.name }).from(projects).where(eq(projects.id, run.projectId));
  if (!project) throw new Error('Run setup is incomplete (project missing)');
  // What earlier attempts of the run left of its limit.
  const { leftUsd } = await reviewAllowance(run);
  let prepared;
  try {
    prepared = await hooks.prepare(run);
    if (leftUsd < NOTHING_LEFT_USD) throw new ReviewRunEnded('failed', 'max_budget');
  } catch (e) {
    // Closed meanwhile, over the limit now, or already answered: the run is over, and is no failure.
    if (!(e instanceof ReviewRunEnded)) throw e;
    await finishRun(run.id, { status: e.status, error: e.status === 'succeeded' ? null : e.message });
    throw err.domain(e.message);
  }
  const credentials = (await runCredentials(profile)).filter((c) => c.provider === 'anthropic');
  secretsPending.set(run.id, [...credentials.map((c) => c.secret), prepared.repo.token]);
  return {
    run: toClaimedRun(run),
    subject: 'pull_request',
    runtime: profile.runtime as 'claude_code' | 'codex',
    profile: { ...bundleProfile(profile), instructions: '', maxBudgetUsd: leftUsd },
    agent: { id: agent.id, name: agent.name, email: agent.email },
    task: null,
    project,
    connectors: [],
    credentials,
    secrets: [],
    repo: prepared.repo,
    checkout: prepared.checkout,
    taskUrl: '',
  };
}

export function start(runId: string, input: StartInput): Promise<RunStart | null> {
  return withRunOrigin(runId, () => startPrepared(runId, input));
}

async function startPrepared(runId: string, input: StartInput): Promise<RunStart | null> {
  // Written now, not at the end: a worker lost mid-run leaves a row the re-queued run continues from.
  await recordRunProgress(runId, { branch: input.branch });
  const claimed = await loadRun(runId);
  let reviewFollowUp: FollowUpBrief | null = null;
  if (isFollowUp(claimed) && claimed.status === 'claimed') {
    // Decided on the commit the worker has, before the run gets a token and the agent a shell.
    if (!input.headSha) throw err.domain('The worker is older than the API and cannot run a follow-up on a pull request; update it');
    try {
      reviewFollowUp = await reviewHooks()!.startFollowUp(claimed, input.headSha);
    } catch (e) {
      if (!(e instanceof ReviewRunEnded)) throw e;
      await endFollowUp(claimed, e);
      return null;
    }
  }
  const started = await startRun(runId);
  if (!started) {
    secretsPending.delete(runId);
    return null; // cancelled during preparation
  }
  if (started.run.subject === 'pull_request') {
    const [blockId] = runBriefNonces(runId, started.run.tokenId!);
    registerRunSecrets(runId, [...(secretsPending.get(runId) ?? []), blockId]);
    secretsPending.delete(runId);
    const brief = await reviewHooks()!.start(started.run, blockId);
    return { token: '', prompt: brief.prompt, promptIfSessionLost: brief.prompt, systemAppend: brief.systemAppend, reportSchema: brief.reportSchema, blockIds: [blockId] };
  }
  if (started.run.subject !== 'task') {
    // The prompt was written when the run was queued (the person's message,
    // the automation's instruction); there is no task brief to build.
    registerRunSecrets(runId, [...(secretsPending.get(runId) ?? []), started.token]);
    secretsPending.delete(runId);
    const hooks = assistantHooks();
    const [profile] = await getDb().db.select({ userId: agentProfiles.userId }).from(agentProfiles).where(eq(agentProfiles.userId, started.run.agentUserId));
    if (hooks && isAssistantTurn(started.run, Boolean(profile))) {
      // The assistant's turn: its rules, and the conversation so far from the
      // stored messages for a session this worker cannot resume (the harness
      // home is local to the worker that held it, or the volume was rebuilt).
      const turn = await hooks.start(started.run);
      // A turn that only answers with a text holds no token either: a worker
      // from before `noTools` would still connect it to ordi, and is refused.
      if (turn.noTools) await revokeRunToken(started.run);
      return { token: turn.noTools ? '' : started.token, prompt: turn.prompt, promptIfSessionLost: turn.promptIfSessionLost, systemAppend: turn.systemAppend, blockIds: [], titleSource: turn.titleSource, ...(turn.noTools ? { noTools: true } : {}), ...(turn.answerSchema ? { answerSchema: turn.answerSchema } : {}) };
    }
    const automation = started.run.subject === 'automation' ? automationHooks() : null;
    if (automation) {
      // Its brief and rules: written for a run nobody watches (automation-prompt.ts).
      const brief = await automation.start(started.run);
      return { token: started.token, prompt: brief.prompt, promptIfSessionLost: brief.prompt, systemAppend: brief.systemAppend, blockIds: [] };
    }
    return { token: started.token, prompt: started.run.prompt, promptIfSessionLost: started.run.prompt, systemAppend: '', blockIds: [] };
  }
  const { profile, agent, task, project, connectors } = await loadSetup(started.run);
  const status = await completionStatus(project.id, profile.completionCategory);
  const ctx: PromptContext = {
    taskId: task.id, ref: `${project.key}-${task.number}`, title: task.title, projectKey: project.key, projectName: project.name,
    completionCategory: profile.completionCategory, completionStatusName: status?.name ?? null,
    branch: input.branch, repoFullName: input.repoFullName, agentName: agent.name, instructions: profile.instructions,
    followUpCommentId: started.run.trigger === 'comment' ? started.run.commentId : null,
    // Whatever the trigger: a mention on a task with no session yet starts an
    // `assigned` run that still answers that comment.
    startedByCommentId: started.run.commentId ?? null,
    requester: await requesterOf(answersTo(started.run)),
    reviewFollowUp,
    resumedAfterStop: started.run.trigger === 'retry' && Boolean(started.run.sessionId),
    connectorSlugs: connectors.map((c) => c.slug),
    pullRequestTemplate: input.pullRequestTemplate,
    secretVars: [],
  };
  // The worker's prepare and start may reach different replicas: whatever this
  // one did not prepare, it resolves again, so every replica scrubs the run's
  // project secrets. The instructions name only the variables that resolved:
  // a provider secret Doppler could not supply is not in the environment.
  const resolved = await resolveRunSecrets({
    id: runId, projectId: project.id, agentUserId: started.run.agentUserId, taskId: task.id, requestedBy: started.run.requestedBy,
  });
  const present = new Set(resolved.vars.map((v) => v.variable));
  ctx.secretVars = (await agentSecretPlan(project.id, started.run.agentUserId, started.run.requestedBy)).use
    .flatMap((u) => u.vars).filter((v) => present.has(v.variable));
  const projectValues = resolved.vars.map((v) => v.value);
  // The briefs' block ids, fresh for this start and one per brief, redacted
  // like secrets wherever the agent writes.
  const [briefId, lostId] = runBriefNonces(runId, started.run.tokenId!);
  // And those of the earlier starts the conversation may continue from.
  const sessionIds = await sessionBriefNonces(runId, started.run.tokenId);
  registerRunSecrets(runId, [...(secretsPending.get(runId) ?? []), ...projectValues, started.token, ...sessionIds]);
  secretsPending.delete(runId);
  return {
    token: started.token,
    // A follow-up on a review whose earlier runs left no session to continue starts with the whole brief.
    prompt: await buildTaskBrief({ ...ctx, ...(reviewFollowUp && !started.run.sessionId ? { sessionLost: true } : {}), nonce: briefId }),
    promptIfSessionLost: await buildTaskBrief({ ...ctx, sessionLost: true, nonce: lostId }),
    systemAppend: buildRulesOfEngagement(ctx),
    // The current start's two first, then the rest of the session's.
    blockIds: [briefId, lostId, ...sessionIds.filter((id) => id !== briefId && id !== lostId)],
  };
}

export async function repository(runId: string) {
  const run = await loadRun(runId);
  if (!run.projectId || run.subject !== 'task') return null;
  // A follow-up pushes where its pull request is.
  const [pr] = isFollowUp(run) ? await getDb().db.select({ repositoryId: gitPullRequests.repositoryId }).from(gitPullRequests).where(eq(gitPullRequests.id, run.pullRequestId!)) : [];
  return isFollowUp(run) && !pr ? null : resolveRepository(run.projectId, pr?.repositoryId);
}

/** Whatever the run held in this process goes when it ends, however it ends. */
async function release(runId: string): Promise<void> {
  secretsPending.delete(runId);
  forgetRunSecrets(runId);
  forgetRunScope(runId);
  await closeRunConnections(runId).catch(() => {});
}

/*
 * The worker's calls for a run – the in-process one's and the remote one's
 * through worker-routes.ts alike – run with the run as the origin of what
 * they publish (core/request-client.ts): the end of a run, its comment on
 * the task and its status move start no automation, as the run's own tool
 * calls do not (R44).
 */

export async function park(runId: string, input: ParkInput): Promise<void> {
  await withRunOrigin(runId, () => parkRun(runId, input));
}

async function parkRun(runId: string, input: ParkInput): Promise<void> {
  const run = await loadRun(runId);
  if (run.subject === 'pull_request') {
    // Reported twice: the first report parked it, and its cost is counted.
    if (run.status === 'running') await parkReview(run, new Date(input.retryAt), input.reason, addUsage(run.usage, input.usage));
    return release(runId);
  }
  await parkRunForQuota(runId, new Date(input.retryAt), input.reason, { sessionId: input.sessionId, branch: input.branch });
  await release(runId);
}

export async function fail(runId: string, error: string): Promise<void> {
  await withRunOrigin(runId, () => failRun(runId, error));
}

/** A review waits for the provider's window with what it has spent, or ends when that was its limit. */
async function parkReview(run: RunRow, retryAt: Date, reason: string, usage: RuntimeUsage): Promise<void> {
  const { leftUsd } = await reviewAllowance({ ...run, usage });
  if (leftUsd < NOTHING_LEFT_USD) await finishRun(run.id, { status: 'failed', error: 'max_budget', usage });
  else await parkRunForQuota(run.id, retryAt, reason, { usage: { ...usage } });
}

async function failRun(runId: string, error: string): Promise<void> {
  const run = await loadRun(runId).catch(() => null);
  const review = run?.subject === 'pull_request';
  // Ended by the platform itself, which said why: the worker only heard that there is nothing to run.
  if (run && (review || isFollowUp(run)) && !isActive(run)) return release(runId);
  await recordRunEvent(runId, 'error', { message: error }).catch(() => {});
  const usage = review && run!.status === 'running' ? addUsage(run!.usage, await estimatedUsage(run!, new Date())) : null;
  await finishRun(runId, { status: 'failed', error: review ? redactPastedSecrets(error) : error, ...(usage ? { usage } : {}) }).catch((e) => logger.warn({ err: e, runId }, 'could not record the failed run'));
  await release(runId);
}

/**
 * What a finished run means for the task: the result in the log, a comment
 * from the agent, the status move, the follow-up from a comment written
 * meanwhile. The worker only reports; the platform decides.
 */
export async function finish(runId: string, report: RunReport): Promise<void> {
  await withRunOrigin(runId, () => finishReported(runId, report));
}

async function finishReported(runId: string, report: RunReport): Promise<void> {
  // As it was before the report: what the attempts of a review cost adds up to it once.
  const before = await loadRun(runId).catch(() => null);
  try {
    await finalize(runId, report);
  } catch (e) {
    await recordRunEvent(runId, 'error', { message: `Finalizing the run failed: ${(e as Error).message}` }).catch(() => {});
    await finishRun(runId, {
      status: 'failed', error: (e as Error).message, sessionId: report.outcome.sessionId,
      branch: report.publish?.pushed ? report.branch : null,
      usage: { ...(before?.subject === 'pull_request' ? addUsage(before.usage, report.outcome.usage) : report.outcome.usage), credentialId: report.usedCredentialId },
    }).catch((err) => logger.warn({ err, runId }, 'could not record the failed run'));
  } finally {
    await release(runId);
  }
}

async function finalize(runId: string, report: RunReport): Promise<void> {
  const { usedCredentialId, aborted, publish } = report;
  // What the run reports is posted as the agent: without the run's secret
  // values and its brief's block id, as the agent's own writes are.
  const outcome = scrub(report.outcome, [...registeredRunSecrets(runId), ...(await sessionBriefNonces(runId))]) as RunReport['outcome'];
  const run = await loadRun(runId);
  if (run.subject === 'pull_request') {
    // Reported twice (a retry of the worker's, R37): the first report stands.
    if (!isActive(run)) return;
    await finalizeReviewRun(run, { ...report, outcome });
    return;
  }
  if (run.subject !== 'task') {
    await finalizeSubjectRun(run, { ...report, outcome });
    return;
  }
  const { profile, agent, task, project } = await loadSetup(run);
  await recordRunEvent(runId, 'result', {
    status: outcome.status, report: outcome.report, message: outcome.message?.slice(0, 4000), error: outcome.error, usage: outcome.usage,
  });
  const actor = await agentActor(agent.id);
  const requester = await requesterOf(answersTo(run));
  const usage = { ...outcome.usage, credentialId: usedCredentialId };
  // The branch as far as anyone else can see it: pushed, or nothing.
  const pushedBranch = publish?.pushed ? report.branch : null;
  const nextSteps = (branch: string | null, limitHint: string | null): string => [
    branch ? `The work so far is on branch ${branch}; Retry on the task continues from it in the same session.` : 'Retry on the task starts the same session again.',
    limitHint,
  ].filter(Boolean).join(' ');

  if (aborted) {
    const timedOut = aborted === 'timeout';
    const reason = timedOut ? `Stopped after ${profile.maxRunMinutes} minutes` : 'Cancelled';
    await postComment(actor, task.id, `Run stopped: ${reason}. ${nextSteps(pushedBranch, timedOut ? 'Raise "Max run minutes" in the agent profile if the task needs longer.' : null)}`, requester).catch(() => {});
    await finishRun(runId, { status: timedOut ? 'failed' : 'cancelled', error: reason, sessionId: outcome.sessionId, branch: pushedBranch, usage });
    return;
  }

  if (outcome.status === 'rate_limited') {
    // The worker parks these itself; a report anyway is a worker that could not, so park here.
    const retryAt = new Date(outcome.retryAt ?? Date.now() + QUOTA_RETRY_DEFAULT_MS);
    await parkRunForQuota(runId, retryAt, outcome.error ?? 'Provider rate limit', { sessionId: outcome.sessionId, branch: pushedBranch });
    return;
  }

  if (outcome.status === 'failed') {
    const error = outcome.error ?? 'unknown error';
    // The provider's reason; the wording only for a worker from before ORD-60, which sends none.
    const failure = outcome.failure !== undefined ? outcome.failure
      : /max_turns|maximum number of turns/i.test(error) ? 'max_turns' : /max_budget/i.test(error) ? 'max_budget' : null;
    const limitHint = failure === 'max_turns'
      ? `The agent used all ${profile.maxTurns} steps ("Max turns" in its profile) before it could report; raise the limit or split the task.`
      : failure === 'max_budget' ? 'The run hit "Max budget" in the agent profile.' : null;
    await postComment(actor, task.id, `I could not finish this run: ${error.slice(0, 500)}. ${nextSteps(pushedBranch, limitHint)}`, requester).catch(() => {});
    await finishRun(runId, { status: 'failed', error, sessionId: outcome.sessionId, branch: pushedBranch, usage });
    return;
  }

  if (outcome.status === 'needs_input') {
    const question = outcome.report?.question ?? outcome.report?.summary ?? outcome.message ?? 'I need more information to continue.';
    await postComment(actor, task.id, `I need input before I can continue:\n\n${question}`, requester).catch(() => {});
    await finishRun(runId, { status: 'needs_input', summary: outcome.report?.summary ?? null, sessionId: outcome.sessionId, branch: report.branch, usage });
    // A reply that arrived while we were still working is the answer. A follow-up knows its own (finishRun).
    if (!isFollowUp(run)) await queueFollowUp(agent.id, task.id, project.id, runId, run.createdAt, outcome.sessionId, report.branch);
    return;
  }

  // succeeded: the worker has pushed and opened the pull request; comment, move status.
  const summary = outcome.report?.summary?.trim() || outcome.message?.trim() || 'Done.';
  if (publish?.error) {
    await postComment(actor, task.id, `${summary}\n\nI could not push the branch: ${publish.error.slice(0, 900)}`, requester).catch(() => {});
    await finishRun(runId, { status: 'failed', error: `push failed: ${publish.error}`, summary, sessionId: outcome.sessionId, branch: report.branch, usage });
    return;
  }
  const prUrl = publish?.prUrl ?? outcome.report?.prUrl ?? run.prUrl ?? null;
  // The branch and the pull request reach the task as git links through the
  // forge's webhook, the same way a person's do; a task link here was a
  // second copy nothing rendered.
  // The agent's own closing comment is the report for the people on the
  // task; the platform's copy of the summary is the fallback for a run that
  // left none (the pull request carries the summary either way).
  const runStartedAt = run.startedAt ?? run.claimedAt ?? run.createdAt;
  if (await agentCommentedSince(task.id, agent.id, runStartedAt).catch(() => false)) {
    await recordRunEvent(runId, 'log', { message: 'The agent left its own closing comment; the report summary goes to the pull request only' });
  } else {
    await postComment(actor, task.id, prUrl ? `${summary}\n\nPull request: ${prUrl}` : summary, requester).catch((e) => logger.warn({ err: e }, 'agent comment failed'));
  }
  const status = await completionStatus(project.id, profile.completionCategory);
  if (status) {
    const [fresh] = await getDb().db.select({ version: tasks.version, statusId: tasks.statusId, category: taskStatuses.category })
      .from(tasks).leftJoin(taskStatuses, eq(taskStatuses.id, tasks.statusId)).where(eq(tasks.id, task.id));
    // A task someone closed while the agent worked stays closed.
    if (fresh && fresh.statusId !== status.id && fresh.category !== 'done' && fresh.category !== 'canceled') {
      await tasksSvc.updateTask(actor, task.id, { statusId: status.id, version: fresh.version }).catch((e) => logger.warn({ err: e }, 'agent status move failed'));
    }
  }
  await finishRun(runId, { status: 'succeeded', summary, sessionId: outcome.sessionId, branch: report.branch, prUrl, usage });
  // R13/R30: a human wrote while we worked (queued or running) – continue in a follow-up.
  if (!isFollowUp(run)) await queueFollowUp(agent.id, task.id, project.id, runId, run.createdAt, outcome.sessionId, report.branch);
}

/**
 * The end of a conversation's or an automation's run: the result in the log
 * and the run's status. No comment, no status move, no follow-up – those are
 * a task's; the assistant and automations read the outcome from the run.
 */
async function finalizeSubjectRun(run: RunRow, report: RunReport): Promise<void> {
  const { outcome, usedCredentialId, aborted } = report;
  await recordRunEvent(run.id, 'result', {
    status: outcome.status, report: outcome.report, message: outcome.message?.slice(0, 4000), error: outcome.error, usage: outcome.usage,
  });
  const usage = { ...outcome.usage, credentialId: usedCredentialId };
  if (aborted) {
    const [profile] = await getDb().db.select({ maxRunMinutes: agentProfiles.maxRunMinutes }).from(agentProfiles).where(eq(agentProfiles.userId, run.agentUserId));
    const timedOut = aborted === 'timeout';
    const minutes = run.subject === 'automation'
      ? (await automationHooks()?.limits(run))?.maxRunMinutes
      : profile?.maxRunMinutes ?? (isAssistantTurn(run, false) ? assistantHooks()?.profile().maxRunMinutes : null);
    const reason = timedOut ? `Stopped after ${minutes ?? '?'} minutes` : 'Cancelled';
    await finishRun(run.id, { status: timedOut ? 'failed' : 'cancelled', error: reason, sessionId: outcome.sessionId, usage });
    return;
  }
  if (outcome.status === 'rate_limited') {
    const retryAt = new Date(outcome.retryAt ?? Date.now() + QUOTA_RETRY_DEFAULT_MS);
    await parkRunForQuota(run.id, retryAt, outcome.error ?? 'Provider rate limit', { sessionId: outcome.sessionId });
    return;
  }
  if (outcome.status === 'failed') {
    await finishRun(run.id, { status: 'failed', error: outcome.error ?? 'unknown error', sessionId: outcome.sessionId, usage });
    return;
  }
  const reported = outcome.report?.summary?.trim() || outcome.message?.trim() || null;
  // An automation that needs a person keeps its question with the summary: its owner reads both in the Inbox.
  const question = outcome.status === 'needs_input' ? outcome.report?.question?.trim() : null;
  const summary = question && !reported?.includes(question) ? [reported, question].filter(Boolean).join('\n\n') : reported;
  // Its own word that it found nothing, unless its log shows it acted: a run that changed something always has something to report.
  const nothingToReport = run.subject === 'automation' && outcome.status === 'succeeded' && outcome.report?.nothingToReport === true
    && !(await runCalledWriteTool(run.id));
  await finishRun(run.id, { status: outcome.status === 'needs_input' ? 'needs_input' : 'succeeded', summary, nothingToReport, sessionId: outcome.sessionId, usage, title: report.title ?? null });
}

const isActive = (run: Pick<RunRow, 'status'>) => (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(run.status);

/**
 * The end of a review's run. What it found is stored first, so whatever
 * happens after – a restart, a forge that is down – the run is not paid for
 * twice; finishRun then has the reviews domain post it.
 */
async function finalizeReviewRun(run: RunRow, report: RunReport): Promise<void> {
  const { outcome, usedCredentialId, aborted } = report;
  await recordRunEvent(run.id, 'result', {
    status: outcome.status, report: outcome.structured ?? null, message: outcome.message?.slice(0, 4000), error: outcome.error, usage: outcome.usage,
  });
  // Stopped before the runtime could say what it cost; a credential tried before that may have said its part.
  const untold = Boolean(aborted) || (outcome.status === 'failed' && !outcome.usage.turns);
  const estimate = untold ? await estimatedUsage(run, new Date()) : {};
  const usage = { ...addUsage(run.usage, { ...outcome.usage, costUsd: Math.max(outcome.usage.costUsd ?? 0, estimate.costUsd ?? 0) }), credentialId: usedCredentialId };
  if (aborted) {
    await finishRun(run.id, { status: aborted === 'timeout' ? 'failed' : 'cancelled', error: aborted === 'timeout' ? 'timeout' : 'Cancelled', usage });
    return;
  }
  if (outcome.status === 'rate_limited') {
    const retryAt = new Date(outcome.retryAt ?? Date.now() + QUOTA_RETRY_DEFAULT_MS);
    await parkReview(run, retryAt, outcome.error ?? 'Provider rate limit', usage);
    return;
  }
  if (outcome.status === 'failed') {
    const failure = outcome.failure === 'max_turns' || outcome.failure === 'max_budget' ? outcome.failure : null;
    await finishRun(run.id, { status: 'failed', error: failure ?? redactPastedSecrets(outcome.error ?? 'unknown error'), usage });
    return;
  }
  const secrets = [...registeredRunSecrets(run.id), ...(await sessionBriefNonces(run.id))];
  const answered = await reviewHooks()?.report(run, outcome, secrets);
  await finishRun(run.id, answered ? { status: 'succeeded', usage } : { status: 'failed', error: 'bad_output', usage });
}

/** R13/R30: a human comment written during the run becomes the next run's prompt. */
async function queueFollowUp(agentUserId: string, taskId: string, projectId: string, parentRunId: string, since: Date | null, sessionId: string | null, branch: string | null): Promise<void> {
  // An agent on the task follows up on any human comment (R30). One that is
  // not – a mention started it – follows up only on a comment that mentions
  // it again and whose author may put work on it (R49), as the dispatcher would.
  const { db } = getDb();
  const [assigned] = await db.select({ userId: schema.taskAssignees.userId }).from(schema.taskAssignees)
    .where(and(eq(schema.taskAssignees.taskId, taskId), eq(schema.taskAssignees.userId, agentUserId)));
  const followUp = await newestHumanCommentSince(taskId, since, agentUserId, { startingMentionsOnly: !assigned });
  if (!followUp) return;
  const queued = await queueRun({
    agentUserId, taskId, projectId, trigger: sessionId ? 'comment' : 'assigned', requestedBy: followUp.authorId,
    commentId: followUp.id, parentRunId, sessionId, branch, originRunId: await originOfComment(followUp.id),
  });
  if (!queued) await passToFollowUp(taskId, agentUserId, followUp.id);
}

/** The backend for a worker that shares the API's process: the services, called directly. */
export const localRunBackend: RunBackend = {
  apiBase: () => `http://localhost:${env.port}/api/v1`,
  heartbeat,
  claim,
  prepare,
  start,
  progress: (runId, input) => recordRunProgress(runId, input),
  touch: (runId) => touchRun(runId),
  event: (runId, type, payload) => recordRunEvent(runId, type, payload),
  prunableAgentDirs: (dirs, olderThan) => prunableAgentDirs(dirs, new Date(olderThan)),
  cancelRequested: (runId) => cancelRequested(runId),
  repository,
  park,
  finish,
  fail,
  saveCredential: (runId, credentialId, secret) => saveRotatedCredential(credentialId, secret, { runId }),
};
