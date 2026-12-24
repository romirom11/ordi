/**
 * What a dry run would have done, recorded instead of run (plan
 * 2026-12-24-003, R24). Two places hand calls here, both by the run's own
 * token: the MCP endpoint, for every ordi tool that is not a read
 * (packages/mcp/src/dry-run.ts), and the connector gateway, for every
 * connector tool its connector does not mark read-only.
 *
 * This table and the run's own rows are all a dry run writes. That it can
 * write nothing else does not rest on this: the API refuses its token on
 * every request that could change something (core/auth.ts).
 */
import type { DryRunPolicy, DryRunRecord } from '@ordi/mcp/server';
import { getDb, schema, eq, sql } from '@ordi/db';
import { MCP_AUTOMATION_TOOLS, mcpCallApproval, type AutomationDryRunSpec, type McpCallApproval } from '@ordi/shared';
import { ulid } from 'ulid';
import { activeRunSecrets, scrubDeep } from '../../core/agent-write-scrub';
import { stripNul, withoutFileLinks } from './run-events';

const { agentRuns, agentDryRunCalls, users } = schema;

/** The longest text kept of one argument: enough to read what it would write, not a file's bytes. */
const TEXT_MAX = 8_000;
/** The most calls one dry run records: past it the run is told so, and the list says what it holds. */
const CALLS_MAX = 500;

/** Arguments that carry a credential a person handed over, such as connect_channel's botToken: named, never kept. */
const CREDENTIAL = /(token|password|secret|api_?key)$/i;

function cutLong(value: unknown): unknown {
  if (typeof value === 'string') return value.length > TEXT_MAX ? `${value.slice(0, TEXT_MAX)}… (${value.length} characters)` : value;
  if (Array.isArray(value)) return value.map(cutLong);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' && v && CREDENTIAL.test(k) ? '(hidden)' : cutLong(v)]));
  return value;
}

/** The dry run's spec on a run's row, or null for a real run. */
export function dryRunSpec(run: { dryRun: unknown }): AutomationDryRunSpec | null {
  return (run.dryRun as AutomationDryRunSpec | null) ?? null;
}

export interface DryRunCall {
  tool: string;
  arguments: Record<string, unknown>;
  connector?: string | null;
}

/** An ordi tool that a run of an automation is refused, though it is recorded here: it changes no automation (automations/access.ts), so nobody would be asked either. */
export const runMayNot = (tool: string): boolean => (MCP_AUTOMATION_TOOLS as readonly string[]).includes(tool);

/** Records one call of the dry run the token was made for, and says how a real run's would have gone. */
export async function recordDryRunCall(tokenId: string, call: DryRunCall): Promise<DryRunRecord> {
  const { db } = getDb();
  const [run] = await db.select({ id: agentRuns.id, dryRun: agentRuns.dryRun }).from(agentRuns).where(eq(agentRuns.tokenId, tokenId));
  const spec = run && dryRunSpec(run);
  if (!run || !spec) throw new Error('This token belongs to no dry run.');
  const secrets = await activeRunSecrets(tokenId);
  const args = cutLong(stripNul(withoutFileLinks(scrubDeep(call.arguments, secrets?.values ?? []))));
  const refused = !call.connector && runMayNot(call.tool);
  // A connector's tool never waits: the approval is ordi's own.
  const approval: McpCallApproval = spec.asksFirst && !call.connector && !refused ? mcpCallApproval(call.tool, call.arguments) : 'never';
  const n = await db.transaction(async (tx) => {
    // Calls made at once number themselves one after the other.
    await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, run.id)).for('update');
    const [last] = await tx.select({ n: sql<number>`coalesce(max(${agentDryRunCalls.seq}), 0)::int` }).from(agentDryRunCalls).where(eq(agentDryRunCalls.runId, run.id));
    const seq = Number(last?.n ?? 0) + 1;
    if (seq > CALLS_MAX) throw new Error(`The dry run has already recorded ${CALLS_MAX} calls, the most it keeps. Stop and write the report.`);
    await tx.insert(agentDryRunCalls).values({ id: ulid(), runId: run.id, seq, tool: call.tool, connector: call.connector ?? null, arguments: args, approval });
    return seq;
  });
  const [owner] = approval === 'never' ? [] : await db.select({ name: users.name }).from(users).where(eq(users.id, spec.ownerId));
  return { n, approval, waitingOn: owner?.name ?? null, ...(refused ? { refused } : {}) };
}

/** The policy the MCP endpoint builds the catalog with for a dry run's token. */
export function dryRunPolicy(token: { id: string }): DryRunPolicy {
  return { record: (call) => recordDryRunCall(token.id, call) };
}
