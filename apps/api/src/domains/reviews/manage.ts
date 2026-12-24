/**
 * Reviews as people and agents see and steer them (plan 2026-12-24-001, R9,
 * R12, R26, R27): the project's settings, its pull requests with their last
 * review, and asking for one. The web and MCP both come through here.
 */
import { getDb, schema, eq, and, asc, desc, inArray, isNull, lt, sql } from '@ordi/db';
import {
  FOLLOW_UP_ROUNDS, type ReviewFollowUpStatus, type ReviewNotSentReason,
  type BuildReason, type BuildReport, type BuildStatus, type CodeReviewSettingsInput, type RequestReviewByRefInput, type ReviewBlocker, type ReviewComparison, type ReviewFinding,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { accessibleProjectIds, assertProject, effectiveProjectRole } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { originRunId } from '../../core/request-client';
import { err } from '../../lib/errors';
import { agentAssignRefusals, assertCanAssignAgents } from '../agents/profiles';
import { activeRunForTask, type RunRow } from '../agents/runs';
import { pullRequestUrl, type PullRequestRow } from '../integrations/pull-requests';
import { BITBUCKET_WEB } from '../integrations/bitbucket';
import { loadVisibleTask } from '../projects/task-ref';
import { agentBlocker, DEFAULT_SETTINGS, fitsBudget, hasRepository, monthSpend, pickProject, projectsOfRepository, type SettingsRow } from './admission';
import type { BuildRow } from './builds';
import type { NamedCheck } from './checks';
import { authorOf, NOT_SENT_MESSAGES, roundsUsed, sendOnRequest, senderOf, sendRefusal } from './follow-ups';
import { forgeError } from './forge';
import { loadPullRequest, loadReview, queueReview, refreshPullRequest, type ReviewRow } from './service';

const {
  codeReviewSettings, pullRequestReviews, pullRequestBuilds, gitPullRequests, gitPullRequestTasks, gitRepositories, gitConnections, projectRepositories, projects, tasks,
  agentRuns, agentProfiles, projectMembers, users,
} = schema;

// ── Settings ──

export interface CodeReviewSettingsView {
  projectId: string;
  agent: { id: string; name: string } | null;
  reviewEnabled: boolean;
  /** Reacting to failed checks, apart from reviews: with the same agent, instructions and budget. */
  ciEnabled: boolean;
  maxChangedLines: number;
  monthlyBudgetUsd: number;
  maxRunUsd: number;
  instructions: string;
  /** 0 while the project has no settings of its own. */
  version: number;
  /** This calendar month: what reviews and build reports cost, and what those still going may add. */
  month: { spentUsd: number; reservedUsd: number };
  /** What stops the project from reviewing now, on its own or by hand. */
  blockers: ReviewBlocker[];
  /** The project's agents to choose from, and whether the reader may assign each. */
  agents: Array<{ id: string; name: string; runtime: string; enabled: boolean; assignable: boolean }>;
  canEdit: boolean;
}

export async function getSettings(actor: Actor, projectId: string): Promise<CodeReviewSettingsView> {
  const project = await assertProject(actor, projectId, 'viewer');
  const role = effectiveProjectRole(actor, project);
  const { db } = getDb();
  const [row] = await db.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, projectId));
  const values = plain(row);
  const agents = await db.select({ id: users.id, name: users.name, runtime: agentProfiles.runtime, enabled: agentProfiles.enabled, isActive: users.isActive })
    .from(projectMembers).innerJoin(users, eq(users.id, projectMembers.userId)).innerJoin(agentProfiles, eq(agentProfiles.userId, users.id))
    .where(eq(projectMembers.projectId, projectId)).orderBy(asc(users.name));
  const refused = new Set((await agentAssignRefusals(actor, projectId, agents.map((a) => a.id), role)).map((r) => r.userId));
  const month = await monthSpend(db, projectId);
  const [agent] = values.agentUserId ? await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, values.agentUserId)) : [];
  const blockers: ReviewBlocker[] = [];
  if (!await hasRepository(projectId)) blockers.push('no_repository');
  const blocked = await agentBlocker(db, projectId, values.agentUserId);
  if (blocked) blockers.push(blocked);
  if (!fitsBudget({ maxRunUsd: String(values.maxRunUsd), monthlyBudgetUsd: String(values.monthlyBudgetUsd) }, month)) blockers.push('budget');
  return {
    projectId, agent: agent ?? null, reviewEnabled: values.reviewEnabled, ciEnabled: values.ciEnabled, maxChangedLines: values.maxChangedLines, monthlyBudgetUsd: values.monthlyBudgetUsd,
    maxRunUsd: values.maxRunUsd, instructions: values.instructions, version: row?.version ?? 0,
    month: { spentUsd: round(month.spentUsd), reservedUsd: round(month.reservedUsd) }, blockers,
    agents: agents.map((a) => ({ id: a.id, name: a.name, runtime: a.runtime, enabled: a.enabled && a.isActive, assignable: !refused.has(a.id) })),
    canEdit: role === 'admin',
  };
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** The settings as values, the defaults where the project has none. */
function plain(row: SettingsRow | undefined) {
  return {
    agentUserId: row?.agentUserId ?? null, reviewEnabled: row?.reviewEnabled ?? false, ciEnabled: row?.ciEnabled ?? false, maxChangedLines: row?.maxChangedLines ?? DEFAULT_SETTINGS.maxChangedLines,
    monthlyBudgetUsd: Number(row?.monthlyBudgetUsd ?? DEFAULT_SETTINGS.monthlyBudgetUsd), maxRunUsd: Number(row?.maxRunUsd ?? DEFAULT_SETTINGS.maxRunUsd),
    instructions: row?.instructions ?? '',
  };
}

export async function updateSettings(actor: Actor, projectId: string, input: CodeReviewSettingsInput): Promise<CodeReviewSettingsView> {
  const project = await assertProject(actor, projectId, 'admin');
  const role = effectiveProjectRole(actor, project);
  await getDb().db.transaction(async (tx) => {
    await tx.insert(codeReviewSettings).values({ projectId }).onConflictDoNothing();
    const [row] = await tx.select().from(codeReviewSettings).where(eq(codeReviewSettings.projectId, projectId)).for('update');
    const before = plain(row);
    // Version 0 is "no settings yet": the row just made answers to it, one somebody saved does not.
    const untouched = row!.version === 1 && row!.createdAt.getTime() === row!.updatedAt.getTime();
    if (input.version !== undefined && input.version !== row!.version && !(input.version === 0 && untouched)) {
      throw err.conflict('The review settings were changed meanwhile', { version: row!.version });
    }
    const { version: _version, ...changes } = input;
    const next = { ...before, ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) } as typeof before;
    if (next.reviewEnabled && !next.agentUserId) throw err.validation('Choose the agent that reviews first');
    if (next.ciEnabled && !next.agentUserId) throw err.validation('Choose the agent that reads failed builds first');
    if (next.maxRunUsd > next.monthlyBudgetUsd) throw err.validation('The limit per review cannot be over the monthly budget');
    const agentChanged = next.agentUserId !== before.agentUserId;
    if (next.agentUserId && agentChanged) {
      const [agent] = await tx.select({ id: agentProfiles.userId }).from(agentProfiles).where(eq(agentProfiles.userId, next.agentUserId));
      if (!agent) throw err.validation('Only an agent ordi runs can review pull requests');
    }
    // Settings put work on the agent, so they answer to its assign policy (R9). Switching either off is always open, also while the other stays on.
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== before[k]);
    const onlyOff = changed.every((k) => (k === 'reviewEnabled' || k === 'ciEnabled') && !next[k]);
    if (next.agentUserId && !onlyOff && (agentChanged || next.reviewEnabled || next.ciEnabled)) await assertCanAssignAgents(actor, projectId, [next.agentUserId], role);
    await tx.update(codeReviewSettings).set({
      ...next, monthlyBudgetUsd: String(next.monthlyBudgetUsd), maxRunUsd: String(next.maxRunUsd),
      reviewEnabledAt: next.reviewEnabled ? (before.reviewEnabled ? row!.reviewEnabledAt : new Date()) : null,
      ciEnabledAt: next.ciEnabled ? (before.ciEnabled ? row!.ciEnabledAt : new Date()) : null,
    }).where(eq(codeReviewSettings.projectId, projectId));
    await writeActivity(tx, { entityType: 'project', entityId: projectId, action: 'code_review_settings_updated', before, after: next, actorId: actor.userId, actorType: actor.actorType });
  });
  return getSettings(actor, projectId);
}

// ── Reviews and pull requests ──

export interface ReviewView {
  id: string;
  pullRequestId: string;
  projectId: string;
  headSha: string;
  trigger: 'auto' | 'manual';
  requestedBy: { id: string; name: string } | null;
  agent: { id: string; name: string } | null;
  status: string;
  /** Why it was skipped, failed or not posted (REVIEW_REASONS). */
  reason: string | null;
  /** Findings of this review by severity, and how many of them a later review has not found fixed. */
  counts: { major: number; minor: number; open: number } | null;
  /** The comparison with the task in numbers; the lists are in the review itself. */
  comparison: { status: string; reason: string | null; ref: string; missing: number; notAskedFor: number; unclear: number } | null;
  postedUrl: string | null;
  runId: string | null;
  taskRunId: string | null;
  /** What became of it with the pull request's author, an agent; null when nobody's agent wrote it or there is nothing to fix. */
  followUp: ReviewFollowUp | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface ReviewFollowUp {
  status: ReviewFollowUpStatus;
  /** For not_sent: why. */
  reason: ReviewNotSentReason | null;
  /** The author's latest run for this review, once it was sent. */
  run: { id: string; status: string; taskId: string; agent: { id: string; name: string } | null; createdAt: string } | null;
  /** Which of `maxRounds` that run took; null when a person sent it, which takes none, or when the round was given back. */
  round: number | null;
  maxRounds: number;
  /** Who sent it, or asked for it while it waits; null when ordi does on its own. */
  sentBy: { id: string; name: string } | null;
}

export interface ReviewDetail extends Omit<ReviewView, 'comparison'> {
  summary: string | null;
  findings: ReviewFinding[];
  comparison: ReviewComparison | null;
  costUsd: number;
  pullRequest: PullRequestView;
}

/** What ordi did about the failed checks of one commit. */
export interface BuildView {
  id: string;
  pullRequestId: string;
  projectId: string;
  headSha: string;
  status: BuildStatus;
  /** Why it was skipped or failed (BUILD_REASONS). */
  reason: BuildReason | null;
  /** While it waits for other checks to fail: when it is looked at. Null also while it waits for the author to finish. */
  dueAt: string | null;
  /** The failing checks by name; empty until they have been looked at. */
  checks: NamedCheck[];
  /** The project's agent that reads the logs; null when the author fixes it, or nobody does. */
  agent: { id: string; name: string } | null;
  runId: string | null;
  /** In short: the evidence and the fix are in the report itself. */
  report: Pick<BuildReport, 'cause' | 'origin' | 'confidence'> | null;
  /** As on a review. `not_sent` and `needs_person` go with a report by the project's agent. */
  followUp: ReviewFollowUp | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface BuildDetail extends Omit<BuildView, 'report'> {
  report: BuildReport | null;
  costUsd: number;
  pullRequest: PullRequestView;
}

export interface PullRequestView {
  id: string;
  number: number;
  title: string;
  url: string;
  state: string;
  draft: boolean;
  isFork: boolean;
  headRef: string;
  headSha: string;
  baseRef: string | null;
  authorLogin: string | null;
  /** The agent of this project whose run opened it, and how many of its rounds are used; null for anyone else's. */
  authorAgent: { id: string; name: string; taskId: string; roundsUsed: number; maxRounds: number } | null;
  repository: { id: string; fullName: string; provider: string };
  /** The tasks it names, of the project asked about. */
  tasks: Array<{ id: string; ref: string; title: string }>;
  updatedAt: string;
  /** The latest one of a project the reader can open; null when there is none. */
  lastReview: ReviewView | null;
  /** The latest failed build looked at, by the same rule. Its `headSha` says whether it is of the head. */
  lastBuild: BuildView | null;
}

/** What a review's row names by id: people and agents, and the author's runs. */
interface Named { names: Map<string, string>; runs: Map<string, RunRow> }

async function namesOf(reviews: readonly ReviewRow[], builds: readonly BuildRow[] = []): Promise<Named> {
  const { db } = getDb();
  const rows = [...reviews, ...builds.map((b) => ({ requestedBy: null, agentUserId: b.agentUserId, followUpAskedBy: null, followUpRunId: b.followUpRunId }))];
  const runIds = rows.flatMap((r) => (r.followUpRunId ? [r.followUpRunId] : []));
  const runs = runIds.length ? await db.select().from(agentRuns).where(inArray(agentRuns.id, runIds)) : [];
  const ids = [...new Set([...rows.flatMap((r) => [r.requestedBy, r.agentUserId, r.followUpAskedBy]), ...runs.flatMap((r) => [r.agentUserId, r.sentBy])].filter((id): id is string => Boolean(id)))];
  const people = ids.length ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  return { names: new Map(people.map((u) => [u.id, u.name])), runs: new Map(runs.map((r) => [r.id, r])) };
}

const personIn = ({ names }: Named) => (id: string | null) => (id && names.has(id) ? { id, name: names.get(id)! } : null);

function followUpView(r: { followUp: string | null; followUpReason: string | null; followUpRunId: string | null; followUpAskedBy?: string | null }, named: Named): ReviewFollowUp | null {
  if (!r.followUp) return null;
  const person = personIn(named);
  const run = r.followUpRunId ? named.runs.get(r.followUpRunId) : undefined;
  return {
    status: r.followUp as ReviewFollowUpStatus, reason: r.followUpReason as ReviewNotSentReason | null,
    run: run ? { id: run.id, status: run.status, taskId: run.taskId!, agent: person(run.agentUserId), createdAt: run.createdAt.toISOString() } : null,
    round: run?.round ?? null, maxRounds: FOLLOW_UP_ROUNDS, sentBy: person(r.followUpAskedBy ?? run?.sentBy ?? null),
  };
}

function buildView(b: BuildRow, named: Named): BuildView {
  const report = b.report as BuildReport | null;
  return {
    id: b.id, pullRequestId: b.pullRequestId, projectId: b.projectId, headSha: b.headSha, status: b.status as BuildStatus, reason: b.reason as BuildReason | null,
    dueAt: b.dueAt?.toISOString() ?? null, checks: b.checks as NamedCheck[], agent: personIn(named)(b.agentUserId), runId: b.runId,
    report: report && { cause: report.cause, origin: report.origin, confidence: report.confidence }, followUp: followUpView(b, named),
    createdAt: b.createdAt.toISOString(), finishedAt: b.finishedAt?.toISOString() ?? null,
  };
}

function reviewView(r: ReviewRow, named: Named): ReviewView {
  const findings = r.findings as ReviewFinding[] | null;
  const c = r.comparison as ReviewComparison | null;
  const person = personIn(named);
  return {
    id: r.id, pullRequestId: r.pullRequestId, projectId: r.projectId, headSha: r.headSha, trigger: r.trigger as 'auto' | 'manual',
    requestedBy: person(r.requestedBy), agent: person(r.agentUserId), status: r.status, reason: r.reason,
    counts: findings && {
      major: findings.filter((f) => f.severity === 'major').length, minor: findings.filter((f) => f.severity === 'minor').length,
      open: findings.filter((f) => !f.resolvedAt).length,
    },
    comparison: c && { status: c.status, reason: c.reason, ref: c.ref, missing: c.missing.length, notAskedFor: c.notAskedFor.length, unclear: c.unclear.length },
    postedUrl: r.postedUrl, runId: r.runId, taskRunId: r.taskRunId, followUp: followUpView(r, named), createdAt: r.createdAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

/** Pull requests as the reader may see them: the tasks of `projectId` only, and no review of a project closed to them. */
async function pullRequestViews(actor: Actor, rows: readonly PullRequestRow[], projectId: string): Promise<PullRequestView[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const ids = rows.map((r) => r.id);
  const open = await accessibleProjectIds(actor);
  const [repositories, linked, reviews, builds] = await Promise.all([
    db.select({ id: gitRepositories.id, fullName: gitRepositories.fullName, provider: gitConnections.provider }).from(gitRepositories)
      .innerJoin(gitConnections, eq(gitConnections.id, gitRepositories.connectionId)).where(inArray(gitRepositories.id, [...new Set(rows.map((r) => r.repositoryId))])),
    db.select({ pullRequestId: gitPullRequestTasks.pullRequestId, id: tasks.id, number: tasks.number, title: tasks.title, key: projects.key })
      .from(gitPullRequestTasks).innerJoin(tasks, and(eq(tasks.id, gitPullRequestTasks.taskId), isNull(tasks.deletedAt)))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(inArray(gitPullRequestTasks.pullRequestId, ids), eq(tasks.projectId, projectId))).orderBy(asc(tasks.number)),
    open.length
      ? db.selectDistinctOn([pullRequestReviews.pullRequestId]).from(pullRequestReviews)
        .where(and(inArray(pullRequestReviews.pullRequestId, ids), inArray(pullRequestReviews.projectId, open)))
        .orderBy(pullRequestReviews.pullRequestId, desc(pullRequestReviews.createdAt), desc(pullRequestReviews.id))
      : [],
    open.length
      ? db.selectDistinctOn([pullRequestBuilds.pullRequestId]).from(pullRequestBuilds)
        .where(and(inArray(pullRequestBuilds.pullRequestId, ids), inArray(pullRequestBuilds.projectId, open)))
        .orderBy(pullRequestBuilds.pullRequestId, desc(pullRequestBuilds.createdAt), desc(pullRequestBuilds.id))
      : [],
  ]);
  const named = await namesOf(reviews, builds);
  const opened = rows.flatMap((r) => (r.openedRunId ? [r.openedRunId] : []));
  const authors = new Map((opened.length
    ? await db.select({ runId: agentRuns.id, id: users.id, name: users.name, taskId: agentRuns.taskId }).from(agentRuns).innerJoin(users, eq(users.id, agentRuns.agentUserId))
      .where(and(inArray(agentRuns.id, opened), eq(agentRuns.subject, 'task'), eq(agentRuns.projectId, projectId)))
    : []).map((a) => [a.runId, a]));
  const rounds = await roundsUsed(rows.filter((r) => authors.has(r.openedRunId ?? '')).map((r) => r.id));
  return rows.map((pr) => {
    const author = authors.get(pr.openedRunId ?? '');
    const review = reviews.find((r) => r.pullRequestId === pr.id);
    const build = builds.find((b) => b.pullRequestId === pr.id);
    const repository = repositories.find((r) => r.id === pr.repositoryId);
    return {
      id: pr.id, number: pr.number, title: pr.title, url: pr.url, state: pr.state, draft: pr.draft, isFork: pr.isFork, headRef: pr.headRef, headSha: pr.headSha,
      baseRef: pr.baseRef, authorLogin: pr.authorLogin,
      authorAgent: author ? { id: author.id, name: author.name, taskId: author.taskId!, roundsUsed: rounds.get(pr.id) ?? 0, maxRounds: FOLLOW_UP_ROUNDS } : null,
      repository: { id: pr.repositoryId, fullName: repository?.fullName ?? '', provider: repository?.provider ?? '' },
      tasks: linked.filter((t) => t.pullRequestId === pr.id).map((t) => ({ id: t.id, ref: `${t.key}-${t.number}`, title: t.title })),
      updatedAt: (pr.forgeUpdatedAt ?? pr.updatedAt).toISOString(), lastReview: review ? reviewView(review, named) : null,
      lastBuild: build ? buildView(build, named) : null,
    };
  });
}

export async function listProjectPullRequests(actor: Actor, projectId: string, q: { state: 'open' | 'merged' | 'closed' | 'all'; cursor?: string; limit: number }) {
  await assertProject(actor, projectId, 'viewer');
  const rows = await getDb().db.select({ pr: gitPullRequests }).from(gitPullRequests)
    .innerJoin(projectRepositories, and(eq(projectRepositories.repositoryId, gitPullRequests.repositoryId), eq(projectRepositories.projectId, projectId)))
    .where(and(q.state === 'all' ? undefined : eq(gitPullRequests.state, q.state), q.cursor ? lt(gitPullRequests.id, q.cursor) : undefined))
    .orderBy(desc(gitPullRequests.id)).limit(q.limit + 1);
  const page = rows.slice(0, q.limit).map((r) => r.pr);
  return { data: await pullRequestViews(actor, page, projectId), nextCursor: rows.length > q.limit ? page.at(-1)!.id : null };
}

/** A task's pull requests, newest first, by its id or ref. */
export async function listTaskPullRequests(actor: Actor, idOrRef: string) {
  const task = await loadVisibleTask(actor, idOrRef, 'viewer');
  const rows = await getDb().db.select({ pr: gitPullRequests }).from(gitPullRequestTasks)
    .innerJoin(gitPullRequests, eq(gitPullRequests.id, gitPullRequestTasks.pullRequestId))
    .where(eq(gitPullRequestTasks.taskId, task.id)).orderBy(desc(gitPullRequests.id)).limit(50);
  return { data: await pullRequestViews(actor, rows.map((r) => r.pr), task.projectId) };
}

/** The date a review is listed under: when it ended, or was asked for while it goes on. A refusal that comes up again keeps its row and moves its date. */
const listedAt = sql`coalesce(${pullRequestReviews.finishedAt}, ${pullRequestReviews.createdAt})`;

/** The project's reviews, newest first: also those that were skipped, with their reason. The cursor is a review's id: the page goes on below its date. */
export async function listProjectReviews(actor: Actor, projectId: string, q: { pullRequestId?: string; cursor?: string; limit: number }) {
  await assertProject(actor, projectId, 'viewer');
  const rows = await getDb().db.select({ review: pullRequestReviews, pr: gitPullRequests }).from(pullRequestReviews)
    .innerJoin(gitPullRequests, eq(gitPullRequests.id, pullRequestReviews.pullRequestId))
    .where(and(
      eq(pullRequestReviews.projectId, projectId), q.pullRequestId ? eq(pullRequestReviews.pullRequestId, q.pullRequestId) : undefined,
      q.cursor ? sql`(${listedAt}, ${pullRequestReviews.id}) < (select coalesce(c.finished_at, c.created_at), c.id from pull_request_reviews c where c.id = ${q.cursor})` : undefined,
    ))
    .orderBy(desc(listedAt), desc(pullRequestReviews.id)).limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const [named, costs] = await Promise.all([namesOf(page.map((r) => r.review)), costsOf(page.map((r) => r.review.id))]);
  return {
    data: page.map((r) => ({ ...reviewView(r.review, named), costUsd: costs.get(r.review.id) ?? 0, pullRequest: { id: r.pr.id, number: r.pr.number, title: r.pr.title, url: r.pr.url, state: r.pr.state } })),
    nextCursor: rows.length > q.limit ? page.at(-1)!.review.id : null,
  };
}

/** What the runs of each review, or failed build, have cost so far: its own, not the author's that fix what it found. */
async function costsOf(ids: readonly string[], of: typeof agentRuns.reviewId | typeof agentRuns.buildId = agentRuns.reviewId): Promise<Map<string, number>> {
  const costs = new Map<string, number>();
  if (!ids.length) return costs;
  const runs = await getDb().db.select({ id: of, usage: agentRuns.usage }).from(agentRuns)
    .where(and(inArray(of, [...ids]), eq(agentRuns.subject, 'pull_request')));
  for (const run of runs) costs.set(run.id!, (costs.get(run.id!) ?? 0) + (Number((run.usage as { costUsd?: unknown }).costUsd) || 0));
  return new Map([...costs].map(([id, usd]) => [id, round(usd)]));
}

export async function getReview(actor: Actor, id: string): Promise<ReviewDetail> {
  const r = await loadReview(id);
  if (!r || !(await accessibleProjectIds(actor)).includes(r.projectId)) throw err.notFound('Review not found');
  const pr = await loadPullRequest(r.pullRequestId);
  if (!pr) throw err.notFound('Review not found');
  return {
    ...reviewView(r, await namesOf([r])), summary: r.summary, findings: (r.findings as ReviewFinding[] | null) ?? [], comparison: r.comparison as ReviewComparison | null,
    costUsd: (await costsOf([id])).get(id) ?? 0,
    pullRequest: (await pullRequestViews(actor, [pr], r.projectId))[0]!,
  };
}

// ── Failed builds (U4) ──

/** The date a build is listed under, as a review's is (listedAt): one that waited for long comes up when it ends. */
const buildListedAt = sql`coalesce(${pullRequestBuilds.finishedAt}, ${pullRequestBuilds.createdAt})`;

/** The project's failed builds, newest first, also those nobody had to look at, with their reason. The cursor is a build's id: the page goes on below its date. */
export async function listProjectBuilds(actor: Actor, projectId: string, q: { pullRequestId?: string; cursor?: string; limit: number }) {
  await assertProject(actor, projectId, 'viewer');
  const rows = await getDb().db.select({ build: pullRequestBuilds, pr: gitPullRequests }).from(pullRequestBuilds)
    .innerJoin(gitPullRequests, eq(gitPullRequests.id, pullRequestBuilds.pullRequestId))
    .where(and(
      eq(pullRequestBuilds.projectId, projectId), q.pullRequestId ? eq(pullRequestBuilds.pullRequestId, q.pullRequestId) : undefined,
      q.cursor ? sql`(${buildListedAt}, ${pullRequestBuilds.id}) < (select coalesce(c.finished_at, c.created_at), c.id from pull_request_builds c where c.id = ${q.cursor})` : undefined,
    ))
    .orderBy(desc(buildListedAt), desc(pullRequestBuilds.id)).limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const [named, costs] = await Promise.all([namesOf([], page.map((r) => r.build)), costsOf(page.map((r) => r.build.id), agentRuns.buildId)]);
  return {
    data: page.map((r) => ({ ...buildView(r.build, named), costUsd: costs.get(r.build.id) ?? 0, pullRequest: { id: r.pr.id, number: r.pr.number, title: r.pr.title, url: r.pr.url, state: r.pr.state } })),
    nextCursor: rows.length > q.limit ? page.at(-1)!.build.id : null,
  };
}

export async function getBuild(actor: Actor, id: string): Promise<BuildDetail> {
  const [b] = await getDb().db.select().from(pullRequestBuilds).where(eq(pullRequestBuilds.id, id));
  const pr = b && (await accessibleProjectIds(actor)).includes(b.projectId) ? await loadPullRequest(b.pullRequestId) : null;
  if (!b || !pr) throw err.notFound('Build report not found');
  return {
    ...buildView(b, await namesOf([], [b])), report: b.report as BuildReport | null, costUsd: (await costsOf([id], agentRuns.buildId)).get(id) ?? 0,
    pullRequest: (await pullRequestViews(actor, [pr], b.projectId))[0]!,
  };
}

/** A failed build is looked at once per commit, so its runs have no Retry: neither the reader's nor the author's. */
const onceOnly = () => err.domain('A failed build is looked at once per commit: a new commit that fails is looked at again', { code: 'build_once' });

// ── Asking for a review (R12) ──

/**
 * A review by hand: with the project's agent, also while automatic review is
 * off or the pull request is a draft. A refusal by the limits comes back as
 * a skipped review with its reason, as an automatic one's does.
 */
export async function requestReview(actor: Actor, pullRequestId: string, projectId?: string): Promise<ReviewDetail> {
  const known = await loadPullRequest(pullRequestId);
  const visible = new Set(await accessibleProjectIds(actor));
  const bound = known ? (await projectsOfRepository(known.repositoryId)).filter((p) => visible.has(p.projectId)) : [];
  const able = projectId ? bound.filter((p) => p.projectId === projectId) : bound;
  if (!known || !able.length) throw err.notFound('Pull request not found');
  const withAgent = able.filter((p) => p.settings?.agentUserId);
  const reviewing = (await pickProject(known, withAgent)) ?? able[0]!;
  const project = await assertProject(actor, reviewing.projectId, 'member');
  const agentUserId = reviewing.settings?.agentUserId;
  if (!agentUserId) throw err.domain('No agent reviews pull requests in this project yet: a project admin chooses one in its code review settings', { code: 'no_agent' });
  await assertCanAssignAgents(actor, reviewing.projectId, [agentUserId], effectiveProjectRole(actor, project));

  let fresh;
  try {
    fresh = await refreshPullRequest(known.repositoryId, known.number);
  } catch (e) {
    throw forgeProblem(e);
  }
  if (fresh.now.delivery.state !== 'open') throw err.domain(`The pull request is ${fresh.now.delivery.state}`, { code: 'closed' });
  const tooLarge = fresh.now.additions + fresh.now.deletions > reviewing.settings!.maxChangedLines;
  const fork = fresh.forge.provider === 'bitbucket' && fresh.now.delivery.isFork;
  const queued = await queueReview(
    { pr: fresh.pr, projectId: reviewing.projectId, headSha: fresh.head, trigger: 'manual', requestedBy: actor.userId },
    fork ? 'fork_unsupported' : tooLarge ? 'too_large' : null,
  );
  if (queued.outcome === 'active') throw err.domain('A review of this pull request is already going', { code: 'review_active' });
  await writeActivity(getDb().db, {
    entityType: 'project', entityId: reviewing.projectId, action: 'code_review_requested', actorId: actor.userId, actorType: actor.actorType,
    diff: { pullRequest: fresh.pr.url || String(fresh.pr.number), reviewId: queued.reviewId },
  });
  return getReview(actor, queued.reviewId);
}

function forgeProblem(e: unknown) {
  const failure = forgeError(e);
  return err.domain(failure.refused ? `The forge did not show the pull request: ${failure.message}` : 'The forge does not answer; try again in a moment',
    { code: failure.refused ? 'forge_refused' : 'forge_error' });
}

/** The same for a pull request named by its page or number, which ordi may not have a record of yet. */
export async function requestReviewByRef(actor: Actor, projectId: string, input: RequestReviewByRefInput): Promise<ReviewDetail> {
  await assertProject(actor, projectId, 'member');
  const bound = await getDb().db.select({ id: gitRepositories.id, fullName: gitRepositories.fullName, provider: gitConnections.provider, instanceUrl: gitConnections.instanceUrl })
    .from(projectRepositories).innerJoin(gitRepositories, eq(gitRepositories.id, projectRepositories.repositoryId))
    .innerJoin(gitConnections, eq(gitConnections.id, gitRepositories.connectionId))
    .where(and(eq(projectRepositories.projectId, projectId), inArray(gitConnections.provider, ['github', 'bitbucket'])));
  let target: { repositoryId: string; number: number } | null = null;
  if (input.url !== undefined) {
    const page = new URL(input.url);
    const number = Number(/\/(?:pull|pull-requests)\/(\d{1,9})(?:\/|$)/.exec(page.pathname)?.[1]);
    const repository = number ? bound.find((r) => {
      const url = pullRequestUrl({ fullName: r.fullName, provider: r.provider as 'github' | 'bitbucket', webUrl: r.provider === 'bitbucket' ? BITBUCKET_WEB : r.instanceUrl ?? 'https://github.com' }, number);
      return url && `${page.origin}${page.pathname}/`.toLowerCase().startsWith(`${url}/`.toLowerCase());
    }) : undefined;
    if (repository) target = { repositoryId: repository.id, number };
  } else {
    const among = input.repositoryId ? bound.filter((r) => r.id === input.repositoryId) : bound;
    if (among.length > 1) throw err.validation('The project has several repositories: say which one, or give the pull request\'s url', { repositories: among.map((r) => ({ id: r.id, fullName: r.fullName })) });
    if (among[0]) target = { repositoryId: among[0].id, number: input.number! };
  }
  if (!target) throw err.notFound('No repository of this project has that pull request');
  const [known] = await getDb().db.select({ id: gitPullRequests.id }).from(gitPullRequests)
    .where(and(eq(gitPullRequests.repositoryId, target.repositoryId), eq(gitPullRequests.number, target.number)));
  let id = known?.id;
  if (!id) {
    try {
      id = (await refreshPullRequest(target.repositoryId, target.number)).pr.id;
    } catch (e) {
      throw forgeProblem(e);
    }
  }
  return requestReview(actor, id, projectId);
}

/** Retry on a review's run: a new review of the pull request as it is now. */
export async function retryReviewRun(actor: Actor, run: RunRow): Promise<string> {
  if (run.buildId) throw onceOnly();
  const again = await requestReview(actor, run.pullRequestId!, run.projectId!);
  if (!again.runId) throw err.domain(`The review was not started: ${again.reason}`, { code: again.reason });
  return again.runId;
}

// ── Back to the author (R30) ──

/**
 * A review to the agent that wrote the pull request, on request. A person
 * with write access to the project sends it at any time. The request of an
 * agent, or of an automation's run, is ordi's own send: it takes a round and
 * meets every condition of one. The agent's assign policy holds for all of
 * them, as for any work put on it.
 */
export async function sendReviewToAuthor(actor: Actor, id: string): Promise<ReviewDetail> {
  const r = await loadReview(id);
  if (!r || !(await accessibleProjectIds(actor)).includes(r.projectId)) throw err.notFound('Review not found');
  const pr = await loadPullRequest(r.pullRequestId);
  const refusal = await sendRefusal(actor, r.projectId, pr);
  if (refusal) throw refusal;
  const by = await senderOf(actor, originRunId());
  const sent = await sendOnRequest(id, by);
  if (sent.outcome === 'refused') throw err.domain(NOT_SENT_MESSAGES[sent.reason], { code: sent.reason });
  await writeActivity(getDb().db, {
    entityType: 'project', entityId: r.projectId, action: 'code_review_sent_to_author', actorId: actor.userId, actorType: actor.actorType,
    diff: { pullRequest: pr!.url || String(pr!.number), reviewId: id, ...(sent.outcome === 'sent' ? { runId: sent.runId } : {}) },
  });
  return getReview(actor, id);
}

/** Retry on a follow-up run: its review sent again, now. */
export async function retryFollowUpRun(actor: Actor, run: RunRow): Promise<string> {
  if (run.buildId) throw onceOnly();
  if (!run.reviewId) throw err.domain('This run cannot be retried');
  // Retry starts a run or says it cannot; it does not leave the review waiting.
  if (await activeRunForTask(run.taskId!, run.agentUserId)) throw err.domain('The task already has an active run');
  const { followUp } = await sendReviewToAuthor(actor, run.reviewId);
  if (!followUp?.run || followUp.run.id === run.id) throw err.domain('The task already has an active run');
  return followUp.run.id;
}
