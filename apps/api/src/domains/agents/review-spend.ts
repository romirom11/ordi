/**
 * The money of one review run (plan 2026-12-24-001, R38). A run has the
 * limit it was admitted with (agent_runs.max_budget_usd) for all its
 * attempts together: the credentials it falls back to, the times it was
 * parked, the workers it was started on. Every attempt is a session of its
 * own, so what they cost adds up.
 */
import { getDb, schema, eq } from '@ordi/db';
import type { RuntimeUsage } from './runtime/types';
import { usd } from './runtime/usage';

const { agentProfiles, agentRuns } = schema;
type RunRow = typeof agentRuns.$inferSelect;

export interface ReviewAllowance { limitUsd: number; leftUsd: number; maxRunMinutes: number }

/** What the run may still spend: the project's limit it was admitted with, or the agent's own when that is lower. */
export async function reviewAllowance(run: Pick<RunRow, 'agentUserId' | 'maxBudgetUsd' | 'usage'>): Promise<ReviewAllowance> {
  const [own] = await getDb().db.select({ maxBudgetUsd: agentProfiles.maxBudgetUsd, maxRunMinutes: agentProfiles.maxRunMinutes })
    .from(agentProfiles).where(eq(agentProfiles.userId, run.agentUserId));
  const limitUsd = Math.min(own?.maxBudgetUsd != null ? Number(own.maxBudgetUsd) : Infinity, Number(run.maxBudgetUsd ?? 0));
  const leftUsd = Math.max(0, limitUsd - usd(run.usage));
  return { limitUsd, leftUsd: Math.floor(leftUsd * 10_000 + 1e-6) / 10_000, maxRunMinutes: own?.maxRunMinutes ?? 30 };
}

/**
 * The usage of an attempt that ended without telling what it cost: its worker
 * was lost, or it was stopped at its time limit or by a person. The runtime
 * says the cost only at the end, so it is estimated from the time taken: all
 * that was left, for an attempt that used all the time a run has.
 */
export async function estimatedUsage(run: RunRow, until: Date): Promise<Partial<RuntimeUsage>> {
  if (!run.startedAt) return {};
  const { leftUsd, maxRunMinutes } = await reviewAllowance(run);
  const durationMs = Math.max(0, until.getTime() - run.startedAt.getTime());
  const share = Math.min(1, durationMs / (maxRunMinutes * 60_000));
  return { costUsd: Math.round(leftUsd * share * 10_000) / 10_000, durationMs };
}
