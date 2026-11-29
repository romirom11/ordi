/**
 * Scheduled automations (plan 2026-11-28-001, U6, R29-R30, R32-R34,
 * R36-R40, R42, KD6, KTD5).
 *
 * An automation is an instruction and a schedule. When it is due, the
 * one-minute ticker claims it (FOR UPDATE SKIP LOCKED, so two tickers never
 * start one slot twice), queues an agent run of the automation and moves
 * `next_run_at` past now in the same transaction: a slot missed while ordi
 * was down runs once on catch-up, not once per missed slot.
 *
 * Who the run is:
 * - personal (`run as me`, needs assistant.use): a conversation-less
 *   assistant turn of the owner – their token, their access, their monthly
 *   assistant limit, and their approval for anything irreversible;
 * - team (needs agents.manage): the chosen agent, with its role, project
 *   memberships and "Ask before irreversible actions".
 *
 * A personal automation is its owner's alone; team automations are read
 * and managed by every holder of agents.manage. A personal one stops when
 * its owner is deactivated, a team one when its agent is disabled (R36).
 * Each run's report reaches the owner's Inbox (inbox.routes.ts), under the
 * automation's notify policy (R37).
 */
import { getDb, schema, eq, and, or, desc, asc, inArray, sql, lte, gte, isNotNull } from '@ordi/db';
import { ulid } from 'ulid';
import {
  AGENT_RUN_ACTIVE_STATUSES, buildAutomationBrief, buildAutomationRules, DEFAULT_SCHEDULE_TIMEZONE, nextScheduledRun,
  type AutomationInput, type AutomationPatch, type AutomationSchedule, type AutomationTrigger,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { env } from '../../env';
import { logger } from '../../lib/logger';
import { safeTimeZone } from '../../lib/timezone';
import { writeActivity } from '../../core/activity';
import { loadRolePermissions } from '../../core/rbac';
import { announceQueuedRun, finishRun, insertSubjectRun, revokeRunToken, type DbOrTx, type RunRow } from '../agents/runs';
import { listRunEvents, recordRunEvent } from '../agents/run-events';
import type { AutomationHooks } from '../agents/automation-hooks';
import { turnRefusal } from '../assistant/settings';

const { agentAutomations: automations, agentAutomationSkips: skips, agentRuns, agentProfiles, users, workspaceSettings } = schema;

type AutomationRow = typeof automations.$inferSelect;

const ACTIVE = AGENT_RUN_ACTIVE_STATUSES as readonly string[];
const HOUR = 3_600_000;

/** Why ordi switched an automation off (R36). */
export type AutomationStopReason = 'owner_inactive' | 'agent_disabled';

export interface AutomationRunView {
  id: string;
  status: string;
  trigger: string;
  summary: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  costUsd: number | null;
}

export interface AutomationView {
  id: string;
  name: string;
  runAs: 'me' | 'agent';
  owner: { id: string; name: string };
  agent: { id: string; name: string } | null;
  instruction: string;
  schedule: AutomationSchedule;
  enabled: boolean;
  maxTurns: number;
  maxRunMinutes: number;
  maxRunsPerHour: number;
  notify: 'always' | 'needs_attention';
  nextRunAt: string | null;
  lastRun: { id: string; status: string; at: string | null } | null;
  activeRun: { id: string; status: string } | null;
  /** Why it does not run: switched off by ordi, or its owner or agent gone since (R36). */
  stoppedReason: AutomationStopReason | null;
  /** Runs that did not start in the last 24 hours, by reason (R38). */
  skipped: { total: number; reasons: Record<string, number> };
  createdAt: string;
  updatedAt: string;
  version: number;
}

function scheduleOf(row: Pick<AutomationRow, 'trigger'>): AutomationSchedule {
  return (row.trigger as AutomationTrigger).schedule;
}

/** The zone a schedule without its own is read in: the workspace's (Europe/Kyiv unless set). */
export async function workspaceTimeZone(db: DbOrTx = getDb().db): Promise<string> {
  const [row] = await db.select({ timezone: workspaceSettings.timezone }).from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace'));
  return safeTimeZone(row?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE);
}

/** The schedule as stored: local times carry the zone they are read in, so a later change of the workspace's does not move them. */
function withZone(schedule: AutomationSchedule, timeZone: string): AutomationSchedule {
  return schedule.kind === 'interval' ? schedule : { ...schedule, timezone: schedule.timezone ?? timeZone };
}

/** A schedule as text with its keys in order: jsonb hands keys back in its own order. */
function canonical(schedule: AutomationSchedule): string {
  return JSON.stringify(Object.fromEntries(Object.entries(schedule).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))));
}

/** The first run of a schedule saved or switched on now; a `once` in the past is refused. */
function firstRun(schedule: AutomationSchedule, now: Date): Date {
  const next = nextScheduledRun(schedule, now);
  if (!next) throw err.validation('That date and time has already passed', { schedule: 'past' });
  return next;
}

/* ─────────────────────────── Access ─────────────────────────── */

/** Only a person manages automations: an agent's token never makes one. */
function assertPerson(actor: Actor): void {
  if (actor.actorType !== 'user') throw err.forbidden('Only a person can manage automations');
}

/** A personal automation is its owner's alone; a team one is every agents manager's. */
function mayManage(actor: Actor, row: Pick<AutomationRow, 'runAs' | 'ownerId'>): boolean {
  if (row.runAs === 'me') return row.ownerId === actor.userId && actor.access.permissions.has('assistant.use');
  return actor.access.permissions.has('agents.manage');
}

async function loadManageable(actor: Actor, id: string): Promise<AutomationRow> {
  assertPerson(actor);
  const [row] = await getDb().db.select().from(automations).where(eq(automations.id, id));
  // Someone else's personal automation does not exist for them, whatever their role.
  if (!row || !mayManage(actor, row)) throw err.notFound('Automation not found');
  return row;
}

/** The agent a team automation runs as: an agent of the workspace's, on Claude Code (R13: an MCP-only run). */
async function assertTeamAgent(agentUserId: string): Promise<void> {
  const [agent] = await getDb().db.select({ actorType: users.actorType, runtime: agentProfiles.runtime })
    .from(users).innerJoin(agentProfiles, eq(agentProfiles.userId, users.id)).where(eq(users.id, agentUserId));
  if (!agent || agent.actorType !== 'agent') throw err.validation('Choose one of the workspace\'s agents', { agentUserId: 'not_an_agent' });
  if (agent.runtime !== 'claude_code') {
    throw err.validation('A team automation runs on Claude Code; switch the agent\'s runtime under Settings → Agents, or choose another agent', { agentUserId: 'runtime' });
  }
}

/* ─────────────────────────── Views ─────────────────────────── */

async function views(rows: AutomationRow[], now = new Date()): Promise<AutomationView[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const ids = rows.map((r) => r.id);
  const people = [...new Set(rows.flatMap((r) => [r.ownerId, r.agentUserId]).filter((id): id is string => !!id))];
  const [names, profiles, active, skipRows] = await Promise.all([
    db.select({ id: users.id, name: users.name, isActive: users.isActive }).from(users).where(inArray(users.id, people)),
    db.select({ userId: agentProfiles.userId, enabled: agentProfiles.enabled }).from(agentProfiles).where(inArray(agentProfiles.userId, people)),
    db.select({ id: agentRuns.id, status: agentRuns.status, automationId: agentRuns.automationId }).from(agentRuns)
      .where(and(inArray(agentRuns.automationId, ids), inArray(agentRuns.status, [...ACTIVE]))),
    db.select().from(skips).where(and(inArray(skips.automationId, ids), gte(skips.hour, new Date(now.getTime() - 24 * HOUR)))),
  ]);
  const user = (id: string | null) => (id ? names.find((n) => n.id === id) : undefined);
  return rows.map((r) => {
    const owner = user(r.ownerId);
    const agent = user(r.agentUserId);
    const live: AutomationStopReason | null = r.runAs === 'me'
      ? (owner?.isActive ? null : 'owner_inactive')
      : (agent?.isActive && profiles.find((p) => p.userId === r.agentUserId)?.enabled ? null : 'agent_disabled');
    const reasons: Record<string, number> = {};
    for (const s of skipRows.filter((x) => x.automationId === r.id)) reasons[s.reason] = (reasons[s.reason] ?? 0) + s.count;
    const run = active.find((a) => a.automationId === r.id);
    return {
      id: r.id, name: r.name, runAs: r.runAs as 'me' | 'agent',
      owner: { id: r.ownerId, name: owner?.name ?? '' },
      agent: r.agentUserId ? { id: r.agentUserId, name: agent?.name ?? '' } : null,
      instruction: r.instruction, schedule: scheduleOf(r), enabled: r.enabled,
      maxTurns: r.maxTurns, maxRunMinutes: r.maxRunMinutes, maxRunsPerHour: r.maxRunsPerHour, notify: r.notify as AutomationView['notify'],
      nextRunAt: r.enabled ? r.nextRunAt?.toISOString() ?? null : null,
      lastRun: r.lastRunId ? { id: r.lastRunId, status: r.lastRunStatus ?? 'queued', at: r.lastRunAt?.toISOString() ?? null } : null,
      activeRun: run ? { id: run.id, status: run.status } : null,
      stoppedReason: (r.stoppedReason as AutomationStopReason | null) ?? live,
      skipped: { total: Object.values(reasons).reduce((a, b) => a + b, 0), reasons },
      createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), version: r.version,
    };
  });
}

/** What the caller may manage: their own personal automations, and with agents.manage every team one. */
export async function listAutomations(actor: Actor): Promise<AutomationView[]> {
  assertPerson(actor);
  const mine = actor.access.permissions.has('assistant.use') ? and(eq(automations.runAs, 'me'), eq(automations.ownerId, actor.userId)) : sql`false`;
  const team = actor.access.permissions.has('agents.manage') ? eq(automations.runAs, 'agent') : sql`false`;
  const rows = await getDb().db.select().from(automations).where(or(mine, team)).orderBy(asc(automations.name), asc(automations.id));
  return views(rows);
}

export async function getAutomation(actor: Actor, id: string): Promise<AutomationView> {
  return (await views([await loadManageable(actor, id)]))[0]!;
}

/**
 * What the activity log keeps of an automation. The log is read workspace-
 * wide (audit.read), and a personal automation is its owner's alone: of
 * one, only what it is, never its name or what it is told to do. A team
 * automation is the team's: all of it but its timestamps.
 */
function snapshot(row: Pick<AutomationRow, 'name' | 'instruction' | 'trigger' | 'enabled' | 'maxTurns' | 'maxRunMinutes' | 'maxRunsPerHour' | 'notify' | 'runAs' | 'agentUserId'>) {
  if (row.runAs === 'me') return { runAs: row.runAs, schedule: scheduleOf(row).kind, enabled: row.enabled };
  return {
    name: row.name, instruction: row.instruction, schedule: scheduleOf(row), enabled: row.enabled, runAs: row.runAs, agentUserId: row.agentUserId,
    maxTurns: row.maxTurns, maxRunMinutes: row.maxRunMinutes, maxRunsPerHour: row.maxRunsPerHour, notify: row.notify,
  };
}

/* ─────────────────────────── Writes ─────────────────────────── */

export async function createAutomation(actor: Actor, input: AutomationInput): Promise<AutomationView> {
  assertPerson(actor);
  if (input.runAs === 'me') {
    if (!actor.access.permissions.has('assistant.use')) throw err.forbidden('A personal automation runs through the assistant, which your role does not allow', 'assistant.use');
  } else {
    if (!actor.access.permissions.has('agents.manage')) throw err.forbidden('Only someone who manages agents creates a team automation', 'agents.manage');
    await assertTeamAgent(input.agentUserId!);
  }
  const { db } = getDb();
  const schedule = withZone(input.schedule, await workspaceTimeZone());
  const nextRunAt = firstRun(schedule, new Date());
  const id = ulid();
  const values = {
    id, name: input.name, ownerId: actor.userId, runAs: input.runAs, agentUserId: input.runAs === 'agent' ? input.agentUserId! : null,
    instruction: input.instruction, trigger: { type: 'schedule', schedule } satisfies AutomationTrigger, enabled: input.enabled,
    maxTurns: input.maxTurns, maxRunMinutes: input.maxRunMinutes, maxRunsPerHour: input.maxRunsPerHour, notify: input.notify, nextRunAt,
  };
  await db.transaction(async (tx) => {
    await tx.insert(automations).values(values);
    await writeActivity(tx, { entityType: 'agent_automation', entityId: id, action: 'created', actorId: actor.userId, actorType: actor.actorType, after: snapshot(values) });
  });
  return getAutomation(actor, id);
}

export async function updateAutomation(actor: Actor, id: string, patch: AutomationPatch): Promise<AutomationView> {
  const row = await loadManageable(actor, id);
  if (patch.version !== row.version) throw err.conflict('The automation changed meanwhile', await getAutomation(actor, id));
  const now = new Date();
  // The form sends the schedule with every save: only one that differs from
  // the stored one is a new schedule. A rename moves nothing, and a `once`
  // that already ran stays editable.
  // A local time sent without a zone keeps the one it was saved in.
  const stored = scheduleOf(row);
  const keptZone = (stored.kind !== 'interval' ? stored.timezone : undefined) ?? await workspaceTimeZone();
  const proposed = patch.schedule ? withZone(patch.schedule, keptZone) : null;
  const scheduleChanged = !!proposed && canonical(proposed) !== canonical(stored);
  const schedule = scheduleChanged ? proposed! : stored;
  const enabled = patch.enabled ?? row.enabled;
  const switchedOn = enabled && !row.enabled;
  if (switchedOn) {
    // Switched on again: only once whoever it runs as can run it.
    const [view] = await views([{ ...row, stoppedReason: null }]);
    if (view!.stoppedReason === 'agent_disabled') throw err.domain('Its agent is disabled; enable the agent under Settings → Agents first');
  }
  const set: Partial<typeof automations.$inferInsert> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.instruction !== undefined ? { instruction: patch.instruction } : {}),
    ...(scheduleChanged ? { trigger: { type: 'schedule', schedule } satisfies AutomationTrigger } : {}),
    ...(patch.maxTurns !== undefined ? { maxTurns: patch.maxTurns } : {}),
    ...(patch.maxRunMinutes !== undefined ? { maxRunMinutes: patch.maxRunMinutes } : {}),
    ...(patch.maxRunsPerHour !== undefined ? { maxRunsPerHour: patch.maxRunsPerHour } : {}),
    ...(patch.notify !== undefined ? { notify: patch.notify } : {}),
    enabled,
    // A new schedule, or one switched on again, starts from now: no slot
    // passed while it was off runs on catch-up.
    ...(scheduleChanged || switchedOn ? { nextRunAt: firstRun(schedule, now) } : {}),
    ...(switchedOn ? { stoppedReason: null } : {}),
  };
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const updated = await tx.update(automations).set(set).where(and(eq(automations.id, id), eq(automations.version, row.version))).returning({ id: automations.id });
    if (!updated.length) throw err.conflict('The automation changed meanwhile', null);
    const action = patch.enabled !== undefined && patch.enabled !== row.enabled ? (patch.enabled ? 'enabled' : 'disabled') : 'updated';
    await writeActivity(tx, {
      entityType: 'agent_automation', entityId: id, action, actorId: actor.userId, actorType: actor.actorType,
      before: snapshot(row), after: snapshot({ ...row, ...set } as AutomationRow),
    });
  });
  return getAutomation(actor, id);
}

/** Stop the automation's active run: a queued one ends cancelled, a running one gets the cancel request the worker polls for. */
async function cancelActiveRun(automationId: string, reason: string): Promise<void> {
  const { db } = getDb();
  const active = await db.select().from(agentRuns).where(and(eq(agentRuns.automationId, automationId), inArray(agentRuns.status, [...ACTIVE])));
  for (const run of active) {
    if (run.status === 'running') {
      await db.update(agentRuns).set({ error: 'cancel requested' }).where(eq(agentRuns.id, run.id));
      await recordRunEvent(run.id, 'status', { status: 'cancel_requested', reason });
    } else {
      await revokeRunToken(run);
      await finishRun(run.id, { status: 'cancelled', error: reason });
    }
  }
}

export async function deleteAutomation(actor: Actor, id: string): Promise<void> {
  const row = await loadManageable(actor, id);
  await cancelActiveRun(id, 'automation deleted');
  const { db } = getDb();
  await db.transaction(async (tx) => {
    await tx.delete(automations).where(eq(automations.id, id));
    await writeActivity(tx, { entityType: 'agent_automation', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType, before: snapshot(row) });
  });
}

/* ─────────────────────────── Starting a run ─────────────────────────── */

type Admission =
  | { ok: true }
  | { ok: false; stop: AutomationStopReason; message: string }
  | { ok: false; skip: string; message: string };

/**
 * Whether the automation may start a run now, and if not, why: it stops
 * for good (R36), or this one run is skipped and counted (R38) – the
 * previous run still going, the hourly cap, or the owner's assistant
 * unable to take the turn (switched off, no credential, the month's limit).
 */
async function admission(db: DbOrTx, row: AutomationRow, now: Date): Promise<Admission> {
  if (row.runAs === 'me') {
    const [owner] = await db.select({ id: users.id, isActive: users.isActive, roleId: users.roleId }).from(users).where(eq(users.id, row.ownerId));
    if (!owner?.isActive) return { ok: false, stop: 'owner_inactive', message: 'Its owner is no longer active in this workspace' };
    // Every read on the caller's transaction: the ticker holds one connection for its batch.
    if (!(await loadRolePermissions(owner.roleId, db)).has('assistant.use')) {
      return { ok: false, skip: 'no_permission', message: 'Its owner\'s role no longer lets them use the assistant' };
    }
    const refusal = await turnRefusal(owner.id, db);
    if (refusal) return { ok: false, skip: refusal.reason, message: refusal.message };
  } else {
    const [agent] = await db.select({ isActive: users.isActive, enabled: agentProfiles.enabled })
      .from(users).leftJoin(agentProfiles, eq(agentProfiles.userId, users.id)).where(eq(users.id, row.agentUserId ?? ''));
    if (!agent?.isActive || !agent.enabled) return { ok: false, stop: 'agent_disabled', message: 'Its agent is disabled' };
  }
  const [active] = await db.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(eq(agentRuns.automationId, row.id), inArray(agentRuns.status, [...ACTIVE]))).limit(1);
  if (active) return { ok: false, skip: 'busy', message: 'Its previous run is still going' };
  const [recent] = await db.select({ n: sql<number>`count(*)::int` }).from(agentRuns)
    .where(and(eq(agentRuns.automationId, row.id), gte(agentRuns.createdAt, new Date(now.getTime() - HOUR))));
  if (Number(recent?.n ?? 0) >= row.maxRunsPerHour) {
    return { ok: false, skip: 'hourly_cap', message: `It has run ${row.maxRunsPerHour} times in the last hour, its limit` };
  }
  return { ok: true };
}

async function recordSkip(db: DbOrTx, automationId: string, now: Date, reason: string): Promise<void> {
  const hour = new Date(Math.floor(now.getTime() / HOUR) * HOUR);
  await db.insert(skips).values({ automationId, hour, reason, count: 1 })
    .onConflictDoUpdate({ target: [skips.automationId, skips.hour, skips.reason], set: { count: sql`${skips.count} + 1` } });
}

/** The run's row, in the caller's transaction; announced once that has committed. */
async function insertRun(db: DbOrTx, row: AutomationRow, now: Date, trigger: 'schedule' | 'manual', requestedBy: string): Promise<string | null> {
  const runId = await insertSubjectRun(db, {
    subject: 'automation', subjectId: row.id, agentUserId: row.runAs === 'me' ? row.ownerId : row.agentUserId!,
    // The brief is written when the run starts (automationRunHooks.start); the
    // row keeps the instruction it was queued for.
    prompt: row.instruction, trigger, requestedBy, createdAt: now,
  });
  if (runId) await db.update(automations).set({ lastRunId: runId, lastRunStatus: 'queued', lastRunAt: now }).where(eq(automations.id, row.id));
  return runId;
}

export interface TickResult {
  queued: string[];
  skipped: number;
  stopped: number;
}

/**
 * The schedule ticker (KTD5), every minute beside the scheduled jobs. Due
 * automations are claimed FOR UPDATE SKIP LOCKED: a second ticker running at
 * the same moment skips the rows this one holds instead of starting them
 * again. Each gets its run (or its skip, or its stop) and its next slot after
 * `now` in the same transaction, so however many slots were missed, one run
 * catches up. Runs are announced to the workers after the commit.
 */
export async function runAutomationTicker(now = new Date(), limit = 50): Promise<TickResult> {
  const { db } = getDb();
  const result: TickResult = { queued: [], skipped: 0, stopped: 0 };
  await db.transaction(async (tx) => {
    const due = await tx.select().from(automations)
      .where(and(eq(automations.enabled, true), isNotNull(automations.nextRunAt), lte(automations.nextRunAt, now)))
      .orderBy(asc(automations.nextRunAt)).limit(limit)
      .for('update', { skipLocked: true });
    for (const row of due) {
      const nextRunAt = nextScheduledRun(scheduleOf(row), now, { previousDue: row.nextRunAt });
      const admitted = await admission(tx, row, now);
      if (!admitted.ok && 'stop' in admitted) {
        await tx.update(automations).set({ enabled: false, stoppedReason: admitted.stop, nextRunAt }).where(eq(automations.id, row.id));
        await writeActivity(tx, { entityType: 'agent_automation', entityId: row.id, action: 'stopped', actorId: null, actorType: 'system', diff: { reason: admitted.stop } });
        result.stopped++;
        continue;
      }
      const runId = admitted.ok ? await insertRun(tx, row, now, 'schedule', row.ownerId) : null;
      if (!runId) {
        await recordSkip(tx, row.id, now, admitted.ok ? 'busy' : admitted.skip);
        result.skipped++;
      } else {
        result.queued.push(runId);
      }
      await tx.update(automations).set({ nextRunAt }).where(eq(automations.id, row.id));
    }
  });
  for (const id of result.queued) await announceQueuedRun(id, 'schedule');
  if (result.queued.length || result.stopped) logger.info(result, 'automation ticker');
  return result;
}

/** "Run now" (R39): a run outside the schedule, which stays as it is. */
export async function runNow(actor: Actor, id: string): Promise<{ runId: string }> {
  await loadManageable(actor, id);
  const { db } = getDb();
  const now = new Date();
  const runId = await db.transaction(async (tx) => {
    // The ticker's lock: a Run now and a due slot never start two runs at once.
    const [row] = await tx.select().from(automations).where(eq(automations.id, id)).for('update');
    if (!row) throw err.notFound('Automation not found');
    const admitted = await admission(tx, row, now);
    if (!admitted.ok) throw err.domain(`It cannot run now: ${admitted.message}.`, 'stop' in admitted ? { stop: admitted.stop } : { skip: admitted.skip });
    const queued = await insertRun(tx, row, now, 'manual', actor.userId);
    if (!queued) throw err.domain('It cannot run now: its previous run is still going.', { skip: 'busy' });
    await writeActivity(tx, { entityType: 'agent_automation', entityId: id, action: 'run_now', actorId: actor.userId, actorType: actor.actorType, diff: { runId: queued } });
    return queued;
  });
  await announceQueuedRun(runId, 'manual');
  return { runId };
}

/* ─────────────────────────── Run history ─────────────────────────── */

function runView(r: RunRow): AutomationRunView {
  const usage = (r.usage as { durationMs?: number; costUsd?: number }) ?? {};
  return {
    id: r.id, status: r.status, trigger: r.trigger, summary: r.summary, error: r.error,
    createdAt: r.createdAt.toISOString(), startedAt: r.startedAt?.toISOString() ?? null, finishedAt: r.finishedAt?.toISOString() ?? null,
    durationMs: typeof usage.durationMs === 'number' ? usage.durationMs
      : r.startedAt && r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
    costUsd: typeof usage.costUsd === 'number' ? usage.costUsd : null,
  };
}

/** The automation's runs, newest first: status, duration and cost (R39). */
export async function listAutomationRuns(actor: Actor, id: string, limit = 20): Promise<AutomationRunView[]> {
  await loadManageable(actor, id);
  const rows = await getDb().db.select().from(agentRuns).where(eq(agentRuns.automationId, id)).orderBy(desc(agentRuns.createdAt)).limit(limit);
  return rows.map(runView);
}

/** One of its runs, however old: an Inbox report may link to one past the newest page. */
export async function getAutomationRun(actor: Actor, id: string, runId: string): Promise<AutomationRunView> {
  await loadManageable(actor, id);
  const [run] = await getDb().db.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.automationId, id)));
  if (!run) throw err.notFound('Run not found');
  return runView(run);
}

/** A run's live log, for whoever manages the automation (R37: the Inbox links here). */
export async function getAutomationRunEvents(actor: Actor, id: string, runId: string, afterSeq: number) {
  await loadManageable(actor, id);
  const [run] = await getDb().db.select({ automationId: agentRuns.automationId }).from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run || run.automationId !== id) throw err.notFound('Run not found');
  return listRunEvents(runId, afterSeq);
}

/* ─────────────────────────── The run's side ─────────────────────────── */

async function automationOf(run: RunRow): Promise<AutomationRow | null> {
  if (!run.automationId) return null;
  const [row] = await getDb().db.select().from(automations).where(eq(automations.id, run.automationId));
  return row ?? null;
}

/** The brief and rules of the run (automation-prompt.ts): who it acts as, what started it, the time where it is read. */
async function startAutomationRun(run: RunRow) {
  const row = await automationOf(run);
  if (!row) throw new Error('The automation this run belongs to is gone');
  const { db } = getDb();
  const [owner] = await db.select({ name: users.name, locale: users.locale }).from(users).where(eq(users.id, row.ownerId));
  const [agent] = row.agentUserId
    ? await db.select({ name: users.name, instructions: agentProfiles.instructions }).from(users)
      .leftJoin(agentProfiles, eq(agentProfiles.userId, users.id)).where(eq(users.id, row.agentUserId))
    : [];
  const [requester] = run.trigger === 'manual' && run.requestedBy
    ? await db.select({ name: users.name }).from(users).where(eq(users.id, run.requestedBy))
    : [];
  const ownerName = owner?.name ?? 'the owner';
  const rules = buildAutomationRules({ ownerName, ownerLocale: owner?.locale ?? 'en', agentName: agent?.name ?? null, appUrl: env.appUrl });
  // A team agent's standing instructions from its profile apply here too.
  const instructions = agent?.instructions?.trim();
  return {
    prompt: buildAutomationBrief({
      // The instruction as it was when the run was queued: an edit since is the next run's.
      name: row.name, schedule: scheduleOf(row), instruction: run.prompt || row.instruction, timeZone: await workspaceTimeZone(), now: new Date(),
      startedBy: requester ? { kind: 'manual', personName: requester.name } : { kind: 'schedule' },
    }),
    systemAppend: instructions ? `${rules}\n\nInstructions for ${agent!.name} from the workspace:\n${instructions}` : rules,
  };
}

/** The run ended: the card's last run follows it. Its report is read into the Inbox from the run itself. */
async function automationRunFinished(run: RunRow): Promise<void> {
  if (!run.automationId) return;
  await getDb().db.update(automations).set({ lastRunId: run.id, lastRunStatus: run.status, lastRunAt: run.finishedAt ?? new Date() })
    .where(and(eq(automations.id, run.automationId), or(eq(automations.lastRunId, run.id), sql`${automations.lastRunId} is null`)));
}

export const automationRunHooks: AutomationHooks = {
  limits: async (run) => {
    const row = await automationOf(run);
    return row ? { maxTurns: row.maxTurns, maxRunMinutes: row.maxRunMinutes } : null;
  },
  start: startAutomationRun,
  finished: automationRunFinished,
};
