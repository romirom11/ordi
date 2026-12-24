/**
 * The workspace's assistant (plan 2026-11-28-001, R23-R25, R43): on or off,
 * the monthly limit per person, this month's usage, and whether a Claude
 * credential is there to spend. Lives next to the credential on Settings →
 * Agents; nothing is added to the credential model.
 */
import { getDb, schema, eq, and, gte, sql, inArray, type Database } from '@ordi/db';
import type { AssistantSettingsInput } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { writeActivity } from '../../core/activity';
import { ENV_CREDENTIAL_ID, ENV_OPENAI_CREDENTIAL_ID, loadCredentialSlots, resolveCredentialChain } from '../agents/credentials';

const { assistantSettings, agentRuns, agentCredentials, users } = schema;
const ROW_ID = 'workspace';

/**
 * Where the reads below go: the database, or a transaction – the automation
 * ticker checks every owner's turn inside its own, on one connection.
 */
type Reader = Pick<Database, 'select'>;

export interface AssistantSettingsView {
  enabled: boolean;
  monthlyTurnLimit: number | null;
  monthlyCostLimitUsd: number | null;
  /** Whether a messenger conversation may read amounts of money; switched on the Messengers card (domains/messengers). */
  messengerAmounts: boolean;
  /** 0 before anyone saved the settings. */
  version: number;
}

export async function loadSettings(reader: Reader = getDb().db): Promise<AssistantSettingsView> {
  const [row] = await reader.select().from(assistantSettings).where(eq(assistantSettings.id, ROW_ID));
  return {
    enabled: row?.enabled ?? false,
    monthlyTurnLimit: row?.monthlyTurnLimit ?? null,
    monthlyCostLimitUsd: row?.monthlyCostLimitUsd != null ? Number(row.monthlyCostLimitUsd) : null,
    messengerAmounts: row?.messengerAmounts ?? false,
    version: row?.version ?? 0,
  };
}

export async function updateSettings(actor: Actor, input: AssistantSettingsInput): Promise<AssistantSettingsView> {
  const { db } = getDb();
  const before = await loadSettings();
  if (input.version !== undefined && input.version !== before.version) throw err.conflict('The assistant settings changed meanwhile', before);
  const set = {
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.monthlyTurnLimit !== undefined ? { monthlyTurnLimit: input.monthlyTurnLimit } : {}),
    ...(input.monthlyCostLimitUsd !== undefined ? { monthlyCostLimitUsd: input.monthlyCostLimitUsd === null ? null : String(input.monthlyCostLimitUsd) } : {}),
    updatedBy: actor.userId,
  };
  await db.insert(assistantSettings).values({ id: ROW_ID, ...set })
    .onConflictDoUpdate({ target: assistantSettings.id, set: { ...set, updatedAt: new Date() } });
  const after = await loadSettings();
  await writeActivity(db, {
    entityType: 'assistant_settings', entityId: ROW_ID, action: 'updated', actorId: actor.userId, actorType: actor.actorType,
    before: { enabled: before.enabled, monthlyTurnLimit: before.monthlyTurnLimit, monthlyCostLimitUsd: before.monthlyCostLimitUsd },
    after: { enabled: after.enabled, monthlyTurnLimit: after.monthlyTurnLimit, monthlyCostLimitUsd: after.monthlyCostLimitUsd },
  });
  return after;
}

/**
 * The kind of the Claude credential a turn would spend first (R23: the
 * workspace primary, then the fallback, then the environment's key), or null
 * when there is none. A Codex credential is not one the assistant can use.
 */
export async function assistantCredentialKind(reader: Reader = getDb().db): Promise<'api_key' | 'subscription' | null> {
  const slots = await loadCredentialSlots(new Date(), reader);
  for (const id of await resolveCredentialChain({ credentialId: null, fallbackCredentialId: null }, slots)) {
    if (id === ENV_OPENAI_CREDENTIAL_ID) continue;
    if (id === ENV_CREDENTIAL_ID) return 'api_key';
    const [cred] = await reader.select({ provider: agentCredentials.provider, kind: agentCredentials.kind }).from(agentCredentials).where(eq(agentCredentials.id, id));
    if (cred?.provider === 'anthropic') return cred.kind === 'subscription' ? 'subscription' : 'api_key';
  }
  return null;
}

/**
 * An assistant turn this month: a person's own conversation run, or a run
 * of their personal automation (R33: an assistant turn too), that was not
 * called off before it started. A team automation's run is its agent's.
 *
 * The month starts by the app's clock (UTC), not the database's: runs such
 * as an automation's are stamped with the app's clock, and the two must
 * agree on which month a run belongs to.
 */
function monthTurns() {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return and(
    inArray(agentRuns.subject, ['conversation', 'automation']),
    gte(agentRuns.createdAt, monthStart),
    sql`(${agentRuns.status} <> 'cancelled' or ${agentRuns.startedAt} is not null)`,
  );
}

const costOf = sql<string>`coalesce(sum((${agentRuns.usage} ->> 'costUsd')::numeric), 0)`;

export interface Usage { turns: number; costUsd: number }

export async function monthUsage(userId: string, reader: Reader = getDb().db): Promise<Usage> {
  const [row] = await reader.select({ turns: sql<number>`count(*)::int`, cost: costOf }).from(agentRuns)
    .where(and(monthTurns(), eq(agentRuns.agentUserId, userId)));
  return { turns: Number(row?.turns ?? 0), costUsd: Number(row?.cost ?? 0) };
}

/** This month's usage by person, for the Assistant card (R25, AE11): busiest first. */
export async function usageByPerson(): Promise<Array<Usage & { userId: string; name: string }>> {
  const { db } = getDb();
  const rows = await db.select({ userId: agentRuns.agentUserId, name: users.name, turns: sql<number>`count(*)::int`, cost: costOf })
    .from(agentRuns).innerJoin(users, and(eq(users.id, agentRuns.agentUserId), eq(users.actorType, 'user')))
    .where(monthTurns()).groupBy(agentRuns.agentUserId, users.name)
    .orderBy(sql`count(*) desc`);
  return rows.map((r) => ({ userId: r.userId, name: r.name, turns: Number(r.turns), costUsd: Number(r.cost) }));
}

export interface TurnRefusal {
  reason: 'assistant_off' | 'no_credential' | 'turn_limit' | 'cost_limit' | 'no_permission';
  message: string;
  limit?: number;
  used?: number;
}

/**
 * Why this person cannot start a turn now, or null (R23, R43, AE11): the
 * assistant is off, there is no Claude credential, or a monthly limit is
 * reached – each named, so the panel can say which.
 */
export async function turnRefusal(userId: string, reader: Reader = getDb().db): Promise<TurnRefusal | null> {
  const settings = await loadSettings(reader);
  if (!settings.enabled) return { reason: 'assistant_off', message: 'The assistant is off in this workspace. Someone who manages agents turns it on in Settings → Agents → Assistant.' };
  if (!await assistantCredentialKind(reader)) return { reason: 'no_credential', message: 'No Claude credential is connected. Someone who manages agents connects Claude in Settings → Agents.' };
  const usage = await monthUsage(userId, reader);
  if (settings.monthlyTurnLimit != null && usage.turns >= settings.monthlyTurnLimit) {
    return {
      reason: 'turn_limit', limit: settings.monthlyTurnLimit, used: usage.turns,
      message: `You have used your ${settings.monthlyTurnLimit} assistant turns for this month (the monthly limit per person in Settings → Agents → Assistant).`,
    };
  }
  if (settings.monthlyCostLimitUsd != null && usage.costUsd >= settings.monthlyCostLimitUsd) {
    return {
      reason: 'cost_limit', limit: settings.monthlyCostLimitUsd, used: Math.round(usage.costUsd * 100) / 100,
      message: `You have used your $${settings.monthlyCostLimitUsd.toFixed(2)} of assistant spend for this month (the monthly limit per person in Settings → Agents → Assistant).`,
    };
  }
  return null;
}
