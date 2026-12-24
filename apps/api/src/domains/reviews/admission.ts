/**
 * Whether a project can review a pull request now (plan 2026-12-24-001,
 * R9, R13, R38): its settings, its agent, and what is left of the month.
 */
import { getDb, schema, eq, and, asc, inArray, isNull, sql } from '@ordi/db';
import { AGENT_RUN_ACTIVE_STATUSES, type ReviewBlocker, type ReviewReason } from '@ordi/shared';
import { workspaceTimeZone } from '../automations/service';
import { ENV_CREDENTIAL_ID, resolveCredentialChain } from '../agents/credentials';
import type { DbOrTx } from '../agents/runs';
import { pullRequestTasks, type PullRequestRow } from '../integrations/pull-requests';

const { codeReviewSettings, agentProfiles, agentCredentials, agentRuns, projectMembers, projects, projectRepositories, gitRepositories, gitConnections, users } = schema;

export type SettingsRow = typeof codeReviewSettings.$inferSelect;

export const DEFAULT_SETTINGS = { maxChangedLines: 3000, monthlyBudgetUsd: 25, maxRunUsd: 2 } as const;

/** The live projects a repository is bound to, each with its settings if it has any. */
export async function projectsOfRepository(repositoryId: string): Promise<Array<{ projectId: string; settings: SettingsRow | null }>> {
  return getDb().db.select({ projectId: projects.id, settings: codeReviewSettings }).from(projectRepositories)
    .innerJoin(projects, and(eq(projects.id, projectRepositories.projectId), isNull(projects.deletedAt)))
    .leftJoin(codeReviewSettings, eq(codeReviewSettings.projectId, projects.id))
    .where(eq(projectRepositories.repositoryId, repositoryId)).orderBy(asc(projects.id));
}

/**
 * Of several projects that could review, the one that does: the project of
 * the task the pull request names, else the one that switched it on first
 * (R9): review, or the reaction to failed checks.
 */
export async function pickProject<T extends { projectId: string; settings: SettingsRow | null }>(
  pr: PullRequestRow, candidates: readonly T[], switchedOn: 'reviewEnabledAt' | 'ciEnabledAt' = 'reviewEnabledAt',
): Promise<T | null> {
  if (candidates.length < 2) return candidates[0] ?? null;
  for (const projectId of (await pullRequestTasks(pr)).keys()) {
    const linked = candidates.find((c) => c.projectId === projectId);
    if (linked) return linked;
  }
  const since = (c: T) => c.settings?.[switchedOn]?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return [...candidates].sort((a, b) => since(a) - since(b) || a.projectId.localeCompare(b.projectId))[0]!;
}

/** What stops the project's agent from reading a pull request; null when nothing does. */
export async function agentBlocker(db: DbOrTx, projectId: string, agentUserId: string | null): Promise<Extract<ReviewBlocker, ReviewReason> | null> {
  if (!agentUserId) return 'no_agent';
  const [agent] = await db.select({ profile: agentProfiles, isActive: users.isActive, member: projectMembers.userId }).from(agentProfiles)
    .innerJoin(users, eq(users.id, agentProfiles.userId))
    .leftJoin(projectMembers, and(eq(projectMembers.userId, agentProfiles.userId), eq(projectMembers.projectId, projectId)))
    .where(eq(agentProfiles.userId, agentUserId));
  if (!agent) return 'no_agent';
  if (!agent.isActive || !agent.profile.enabled) return 'agent_disabled';
  if (!agent.member) return 'agent_not_on_project';
  // Only Claude Code can be held to three tools (R15).
  if (agent.profile.runtime !== 'claude_code') return 'wrong_runtime';
  const chain = await resolveCredentialChain(agent.profile);
  if (chain.includes(ENV_CREDENTIAL_ID)) return null;
  const claude = chain.length
    ? await db.select({ id: agentCredentials.id }).from(agentCredentials).where(and(inArray(agentCredentials.id, chain), eq(agentCredentials.provider, 'anthropic'))).limit(1)
    : [];
  return claude.length ? null : 'no_credential';
}

export interface MonthSpend { spentUsd: number; reservedUsd: number }

/**
 * The month's cost of the project's reviews and build reports, by the workspace's calendar,
 * and what the runs still going may add: each counts at the limit it was
 * admitted with until it reports (R38).
 */
export async function monthSpend(db: DbOrTx, projectId: string): Promise<MonthSpend> {
  const zone = await workspaceTimeZone(db);
  const active = sql`${agentRuns.status} in (${sql.join(AGENT_RUN_ACTIVE_STATUSES.map((s) => sql`${s}`), sql`, `)})`;
  const monthStart = sql`(date_trunc('month', now() at time zone ${zone}) at time zone ${zone})`;
  const [row] = await db.select({
    spent: sql<string>`coalesce(sum(coalesce((${agentRuns.usage} ->> 'costUsd')::numeric, 0)) filter (where not ${active} and ${agentRuns.createdAt} >= ${monthStart}), 0)`,
    reserved: sql<string>`coalesce(sum(${agentRuns.maxBudgetUsd}) filter (where ${active}), 0)`,
  }).from(agentRuns).where(and(eq(agentRuns.subject, 'pull_request'), eq(agentRuns.projectId, projectId)));
  return { spentUsd: Number(row?.spent ?? 0), reservedUsd: Number(row?.reserved ?? 0) };
}

/** Whether one more run fits the month. */
export function fitsBudget(settings: Pick<SettingsRow, 'maxRunUsd' | 'monthlyBudgetUsd'>, month: MonthSpend): boolean {
  return month.spentUsd + month.reservedUsd + Number(settings.maxRunUsd) <= Number(settings.monthlyBudgetUsd) + 1e-9;
}

/** Whether the project has this repository now. */
export async function isBound(projectId: string, repositoryId: string): Promise<boolean> {
  const [row] = await getDb().db.select({ id: projects.id }).from(projectRepositories)
    .innerJoin(projects, and(eq(projects.id, projectRepositories.projectId), isNull(projects.deletedAt)))
    .where(and(eq(projectRepositories.projectId, projectId), eq(projectRepositories.repositoryId, repositoryId)));
  return Boolean(row);
}

/** Whether the project has a repository on a forge reviews know, through a connection that works. */
export async function hasRepository(projectId: string): Promise<boolean> {
  const [row] = await getDb().db.select({ id: gitRepositories.id }).from(projectRepositories)
    .innerJoin(gitRepositories, eq(gitRepositories.id, projectRepositories.repositoryId))
    .innerJoin(gitConnections, eq(gitConnections.id, gitRepositories.connectionId))
    .where(and(eq(projectRepositories.projectId, projectId), eq(gitConnections.status, 'connected'), inArray(gitConnections.provider, ['github', 'bitbucket']))).limit(1);
  return Boolean(row);
}
