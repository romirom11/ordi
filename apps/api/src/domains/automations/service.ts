/**
 * Automations (plan 2026-11-28-001, U6-U7, R29-R44, KD6-KD7, KTD5-KTD7).
 *
 * An automation is an instruction and a trigger: a schedule, or an event in
 * the workspace.
 *
 * A schedule: when it is due, the
 * one-minute ticker claims it (FOR UPDATE SKIP LOCKED, so two tickers never
 * start one slot twice), queues an agent run of the automation and moves
 * `next_run_at` past now in the same transaction: a slot missed while ordi
 * was down runs once on catch-up, not once per missed slot.
 *
 * An event (U7): the `agent_automations` outbox consumer hands each event to
 * startFromEvent, which starts one run per matching automation – its type,
 * its filters on the declared fields (EVENT_TRIGGERS), and only when the
 * identity it runs as would hear the event on the live stream (R35). An
 * event an agent run wrote starts nothing (R44), so no automation starts
 * itself or another one. Each (automation, event) is handled once, however
 * often the outbox delivers it; runs over the hourly cap are skipped and
 * counted (R38). Runs of different events go side by side.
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
 *
 * Trying one out is dry-run.ts: the same run on the same data, with nothing
 * it would change changed.
 */
import { getDb, schema, eq, and, or, desc, asc, inArray, sql, lte, gte, isNotNull } from '@ordi/db';
import { ulid } from 'ulid';
import {
  AGENT_RUN_ACTIVE_STATUSES, AUTOMATION_BOUNDS, AUTOMATION_DEFAULTS, AUTOMATION_NOTIFY, automationChange, buildAutomationBrief, buildAutomationRules, DEFAULT_SCHEDULE_TIMEZONE, eventMatchesFilters, eventPlaceholders, EVENT_TRIGGERS,
  fillPlaceholders, filterableFields, isForkEvent, isPullRequestTrigger, isTriggerEventType, nextScheduledRun, TRIGGER_EVENT_TYPES,
  unknownPlaceholderMessage, unknownPlaceholders,
  type AutomationChange, type AutomationEvent, type AutomationInput, type AutomationLimit, type AutomationNotify, type AutomationOptions, type AutomationPatch, type AutomationSchedule, type AutomationTrigger, type DomainEvent,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { env } from '../../env';
import { sha256 } from '../../lib/crypto';
import { logger } from '../../lib/logger';
import { safeTimeZone } from '../../lib/timezone';
import { writeActivity } from '../../core/activity';
import { loadRolePermissions } from '../../core/rbac';
import { buildAccessContext } from '../../core/access';
import { actorWouldHear, type EventAudience } from '../../core/event-audience';
import { publishEvent } from '../../core/events';
import { moduleEnabled } from '../../core/modules';
import { proposedBy } from '../agents/approval-token';
import { announceQueuedRun, finishRun, insertSubjectRun, revokeRunToken, type DbOrTx, type RunRow } from '../agents/runs';
import { listRunEvents, recordRunEvent } from '../agents/run-events';
import type { AutomationHooks } from '../agents/automation-hooks';
import { dryRunSpec } from '../agents/dry-run-calls';
import { turnRefusal } from '../assistant/settings';
import {
  agentsToRunAs, assertAttended, assertMaySave, assertNotMessenger, assertOwnAgent, assertRight, callerOf, mayReadReports, personBehind, REPORT_WITHHELD, type Caller,
} from './access';

const { agentAutomations: automations, agentAutomationSkips: skips, agentRuns, agentProfiles, users, workspaceSettings, processedEvents } = schema;

export type AutomationRow = typeof automations.$inferSelect;

const ACTIVE = AGENT_RUN_ACTIVE_STATUSES as readonly string[];
const HOUR = 3_600_000;

/** Why ordi switched an automation off (R36). */
export type AutomationStopReason = 'owner_inactive' | 'agent_disabled';

export interface AutomationRunView {
  id: string;
  status: string;
  trigger: string;
  summary: string | null;
  /** The run wrote something this caller may not read: `summary` is null, and `note` says where to read it. */
  reportWithheld?: true;
  note?: string;
  /** It checked and found nothing: under `when_found` its report stayed out of the Inbox. */
  nothingToReport: boolean;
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
  /** What starts it: its schedule, or an event (then `event`). */
  trigger: AutomationTrigger['type'];
  schedule: AutomationSchedule | null;
  event: AutomationEvent | null;
  enabled: boolean;
  maxTurns: number;
  maxRunMinutes: number;
  maxRunsPerHour: number;
  notify: AutomationNotify;
  nextRunAt: string | null;
  lastRun: { id: string; status: string; at: string | null } | null;
  activeRun: { id: string; status: string } | null;
  /** Why it does not run: switched off by ordi, or its owner or agent gone since (R36). */
  stoppedReason: AutomationStopReason | null;
  /** Runs that did not start in the last 24 hours, by reason (R38). */
  skipped: { total: number; reasons: Record<string, number> };
  /** The client or agent that made it ("ordi assistant", "Claude Code"); null when it was made by hand in ordi. */
  createdVia: string | null;
  /** The same for the last change of its instruction or trigger; null when there was none since, or it was by hand. */
  changedVia: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** What it says now, in one word: only an edit changes it, while `version` moves with every run. A change waiting for approval holds to it. */
  rev: string;
}

export function triggerOf(row: Pick<AutomationRow, 'trigger'>): AutomationTrigger {
  return row.trigger as AutomationTrigger;
}

function scheduleOf(row: Pick<AutomationRow, 'trigger'>): AutomationSchedule | null {
  const trigger = triggerOf(row);
  return trigger.type === 'schedule' ? trigger.schedule : null;
}

function eventOf(row: Pick<AutomationRow, 'trigger'>): AutomationEvent | null {
  const trigger = triggerOf(row);
  return trigger.type === 'event' ? trigger.event : null;
}

/** R32: an instruction uses only the placeholders its trigger declares – none for a schedule. */
export function assertPlaceholders(instruction: string, event: AutomationEvent | null): void {
  const unknown = unknownPlaceholders(instruction, event?.type ?? null);
  if (unknown.length) throw err.validation(unknownPlaceholderMessage(unknown), { instruction: unknown });
}

/** The zone a schedule without its own is read in: the workspace's (Europe/Kyiv unless set). */
export async function workspaceTimeZone(db: DbOrTx = getDb().db): Promise<string> {
  const [row] = await db.select({ timezone: workspaceSettings.timezone }).from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace'));
  return safeTimeZone(row?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE);
}

/** The schedule as stored: local times carry the zone they are read in, so a later change of the workspace's does not move them. */
export function withZone(schedule: AutomationSchedule, timeZone: string): AutomationSchedule {
  return schedule.kind === 'interval' ? schedule : { ...schedule, timezone: schedule.timezone ?? timeZone };
}

/** A value as text with its object keys in order: jsonb hands keys back in its own order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)))
    : v));
}

/** AutomationView.rev. */
export function revOf(row: Pick<AutomationRow, 'name' | 'instruction' | 'trigger' | 'enabled' | 'maxTurns' | 'maxRunMinutes' | 'maxRunsPerHour' | 'notify'>): string {
  return sha256(canonical([row.name, row.instruction, row.trigger, row.enabled, row.maxTurns, row.maxRunMinutes, row.maxRunsPerHour, row.notify])).slice(0, 12);
}

/** The first run of a schedule saved or switched on now; a `once` in the past is refused. */
function firstRun(schedule: AutomationSchedule, now: Date): Date {
  const next = nextScheduledRun(schedule, now);
  if (!next) throw err.validation('That date and time has already passed', { schedule: 'past' });
  return next;
}

/* ─────────────────────────── Access ─────────────────────────── */

/** A personal automation is its owner's alone, and their own agent's to see to; a team one is every agents manager's. */
export async function loadManageable(c: Caller, id: string): Promise<AutomationRow> {
  assertNotMessenger(c);
  const [row] = await getDb().db.select().from(automations).where(eq(automations.id, id));
  // Someone else's personal automation does not exist for them, whatever their role.
  if (!row || (row.runAs === 'me' && row.ownerId !== c.personId)) throw err.notFound('Automation not found');
  const permission = row.runAs === 'me' ? 'assistant.use' : 'agents.manage';
  if (!c.actor.access.permissions.has(permission)) {
    // A client is told what to ask for; to a person at the page it is not there.
    if (c.actor.tokenScopes !== null) assertRight(c, permission);
    throw err.notFound('Automation not found');
  }
  return row;
}

/** The agent a team automation runs as: an agent of the workspace's, on Claude Code (R13: an MCP-only run). */
export async function assertTeamAgent(agentUserId: string): Promise<void> {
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
      instruction: r.instruction, trigger: triggerOf(r).type, schedule: scheduleOf(r), event: eventOf(r), enabled: r.enabled,
      maxTurns: r.maxTurns, maxRunMinutes: r.maxRunMinutes, maxRunsPerHour: r.maxRunsPerHour, notify: r.notify as AutomationView['notify'],
      nextRunAt: r.enabled ? r.nextRunAt?.toISOString() ?? null : null,
      lastRun: r.lastRunId ? { id: r.lastRunId, status: r.lastRunStatus ?? 'queued', at: r.lastRunAt?.toISOString() ?? null } : null,
      activeRun: run ? { id: run.id, status: run.status } : null,
      stoppedReason: (r.stoppedReason as AutomationStopReason | null) ?? live,
      skipped: { total: Object.values(reasons).reduce((a, b) => a + b, 0), reasons },
      createdVia: r.createdVia, changedVia: r.changedVia,
      createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), version: r.version, rev: revOf(r),
    };
  });
}

/** What the caller may manage: their own personal automations, and with agents.manage every team one. */
export async function listAutomations(actor: Actor): Promise<AutomationView[]> {
  const c = await callerOf(actor);
  assertNotMessenger(c);
  const mine = actor.access.permissions.has('assistant.use') ? and(eq(automations.runAs, 'me'), eq(automations.ownerId, c.personId)) : sql`false`;
  const team = actor.access.permissions.has('agents.manage') ? eq(automations.runAs, 'agent') : sql`false`;
  const rows = await getDb().db.select().from(automations).where(or(mine, team)).orderBy(asc(automations.name), asc(automations.id));
  return views(rows);
}

export async function getAutomation(actor: Actor, id: string): Promise<AutomationView> {
  return (await views([await loadManageable(await callerOf(actor), id)]))[0]!;
}

const limitOf = (key: 'maxTurns' | 'maxRunMinutes' | 'maxRunsPerHour'): AutomationLimit =>
  ({ min: AUTOMATION_BOUNDS[key][0], max: AUTOMATION_BOUNDS[key][1], default: AUTOMATION_DEFAULTS[key] });

/** What the form offers, for a client that has no form. */
export async function automationOptions(actor: Actor): Promise<AutomationOptions> {
  const c = await callerOf(actor);
  assertNotMessenger(c);
  const person = c.kind !== 'team_agent' && actor.access.permissions.has('assistant.use') ? [{ id: 'me', name: await nameOf(c.personId) }] : [];
  const content = await moduleEnabled('content');
  return {
    timeZone: await workspaceTimeZone(),
    runAs: [...person, ...await agentsToRunAs(c)],
    events: TRIGGER_EVENT_TYPES.filter((type) => content || !type.startsWith('content.')).map((type) => ({
      type, words: EVENT_TRIGGERS[type].words,
      filters: filterableFields(type).map((f) => ({ key: f.key, kind: f.filter! })),
      placeholders: eventPlaceholders(type), forks: isPullRequestTrigger(type),
    })),
    limits: {
      maxTurns: limitOf('maxTurns'), maxRunMinutes: limitOf('maxRunMinutes'), maxRunsPerHour: limitOf('maxRunsPerHour'),
      intervalMinutes: { min: AUTOMATION_BOUNDS.intervalMinutes[0], max: AUTOMATION_BOUNDS.intervalMinutes[1] },
    },
    notify: { default: AUTOMATION_DEFAULTS.notify, options: AUTOMATION_NOTIFY },
  };
}

async function nameOf(userId: string): Promise<string> {
  const [user] = await getDb().db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  return user?.name ?? '';
}

/**
 * What the activity log keeps of an automation. The log is read workspace-
 * wide (audit.read), and a personal automation is its owner's alone: of
 * one, only what it is, never its name or what it is told to do. A team
 * automation is the team's: all of it but its timestamps.
 */
function snapshot(row: Pick<AutomationRow, 'name' | 'instruction' | 'trigger' | 'enabled' | 'maxTurns' | 'maxRunMinutes' | 'maxRunsPerHour' | 'notify' | 'runAs' | 'agentUserId'>) {
  if (row.runAs === 'me') return { runAs: row.runAs, schedule: scheduleOf(row)?.kind ?? null, event: eventOf(row)?.type ?? null, enabled: row.enabled };
  return {
    name: row.name, instruction: row.instruction, trigger: triggerOf(row), enabled: row.enabled, runAs: row.runAs, agentUserId: row.agentUserId,
    maxTurns: row.maxTurns, maxRunMinutes: row.maxRunMinutes, maxRunsPerHour: row.maxRunsPerHour, notify: row.notify,
  };
}

/* ─────────────────────────── Writes ─────────────────────────── */

/**
 * What made the change: null for a signed-in session, which is a person's own
 * hand, else the client's or the agent's name. For an approved proposal it is
 * whoever proposed it.
 */
export async function writtenVia(actor: Actor): Promise<string | null> {
  if (actor.tokenScopes === null) return null;
  return await proposedBy(actor) ?? (actor.clientLabel || (actor.actorType === 'agent' ? actor.name : actor.tokenName) || actor.name);
}

/**
 * Tells the owner (workers/consumers.ts). Somebody at the page or approving a
 * proposal knows already; anything else changed what ordi does by itself with
 * nobody looking on.
 */
async function announceChange(tx: DbOrTx, actor: Actor, automationId: string, change: AutomationChange, via: string | null): Promise<void> {
  if (actor.tokenScopes === null || actor.tokenPurpose === 'approval') return;
  await publishEvent(tx, {
    type: 'automation.changed', aggregateType: 'automation', aggregateId: automationId, payload: { change, via }, actorId: actor.userId, actorType: actor.actorType,
  });
}

/**
 * A new automation as it would be saved, checked. Who may save it is asked by
 * the caller: a proposal is checked here before it is stored, by somebody who
 * may not (proposals.ts).
 */
export async function newAutomation(c: Caller, input: AutomationInput) {
  assertAttended(c);
  assertRight(c, input.runAs === 'me' ? 'assistant.use' : 'agents.manage');
  const agentUserId = input.runAs === 'agent' ? input.agentUserId! : null;
  assertOwnAgent(c, { runAs: input.runAs, agentUserId });
  if (agentUserId) await assertTeamAgent(agentUserId);
  assertPlaceholders(input.instruction, input.event ?? null);
  const trigger: AutomationTrigger = input.event
    ? { type: 'event', event: input.event }
    : { type: 'schedule', schedule: withZone(input.schedule!, await workspaceTimeZone()) };
  return {
    name: input.name, runAs: input.runAs, agentUserId, instruction: input.instruction, trigger, enabled: input.enabled,
    maxTurns: input.maxTurns, maxRunMinutes: input.maxRunMinutes, maxRunsPerHour: input.maxRunsPerHour, notify: input.notify,
    nextRunAt: trigger.type === 'schedule' ? firstRun(trigger.schedule, new Date()) : null,
  };
}

export async function createAutomation(actor: Actor, input: AutomationInput): Promise<AutomationView> {
  const c = await callerOf(actor);
  const checked = await newAutomation(c, input);
  assertMaySave(c);
  const via = await writtenVia(actor);
  const values = { ...checked, id: ulid(), ownerId: c.kind === 'team_agent' ? await personBehind(c) : actor.userId, createdVia: via };
  await getDb().db.transaction(async (tx) => {
    await tx.insert(automations).values(values);
    await writeActivity(tx, { entityType: 'agent_automation', entityId: values.id, action: 'created', actorId: actor.userId, actorType: actor.actorType, after: snapshot(values) });
    await announceChange(tx, actor, values.id, 'created', via);
  });
  return getAutomation(actor, values.id);
}

/** Whether the patch was made for the automation as it is: `version` moves with every write, `rev` only with an edit. */
const isAsRead = (patch: Pick<AutomationPatch, 'version' | 'rev'>, row: AutomationRow): boolean =>
  (patch.version === undefined || patch.version === row.version) && (patch.rev === undefined || patch.rev === revOf(row));

/** What an edit writes, checked; `changed` says whether it leaves anything but the switch different. */
export async function editedAutomation(row: AutomationRow, patch: AutomationPatch) {
  // The form sends the trigger with every save: only one that differs from
  // the stored one is a new trigger. A rename moves nothing, and a `once`
  // that already ran stays editable.
  // A local time sent without a zone keeps the one it was saved in.
  const stored = triggerOf(row);
  const storedSchedule = scheduleOf(row);
  const keptZone = (storedSchedule && storedSchedule.kind !== 'interval' ? storedSchedule.timezone : undefined) ?? await workspaceTimeZone();
  const proposed: AutomationTrigger | null = patch.event ? { type: 'event', event: patch.event }
    : patch.schedule ? { type: 'schedule', schedule: withZone(patch.schedule, keptZone) } : null;
  const newTrigger = !!proposed && canonical(proposed) !== canonical(stored);
  const trigger = newTrigger ? proposed! : stored;
  assertPlaceholders(patch.instruction ?? row.instruction, trigger.type === 'event' ? trigger.event : null);
  const enabled = patch.enabled ?? row.enabled;
  const switchedOn = enabled && !row.enabled;
  if (switchedOn) {
    // Switched on again: only once whoever it runs as can run it.
    const [view] = await views([{ ...row, stoppedReason: null }]);
    if (view!.stoppedReason === 'agent_disabled') throw err.domain('Its agent is disabled; enable the agent under Settings → Agents first');
  }
  const set = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.instruction !== undefined ? { instruction: patch.instruction } : {}),
    ...(newTrigger ? { trigger } : {}),
    ...(patch.maxTurns !== undefined ? { maxTurns: patch.maxTurns } : {}),
    ...(patch.maxRunMinutes !== undefined ? { maxRunMinutes: patch.maxRunMinutes } : {}),
    ...(patch.maxRunsPerHour !== undefined ? { maxRunsPerHour: patch.maxRunsPerHour } : {}),
    ...(patch.notify !== undefined ? { notify: patch.notify } : {}),
    enabled,
    // A new schedule, or one switched on again, starts from now: no slot
    // passed while it was off runs on catch-up. An event has no slots.
    ...(newTrigger || switchedOn ? { nextRunAt: trigger.type === 'schedule' ? firstRun(trigger.schedule, new Date()) : null } : {}),
    ...(switchedOn ? { stoppedReason: null } : {}),
  };
  return {
    set, switchedOn, changed: revOf({ ...row, ...set, enabled: row.enabled }) !== revOf(row),
    // What it does or when is new: it goes by whoever wrote that from now on.
    rewritten: newTrigger || (patch.instruction !== undefined && patch.instruction !== row.instruction),
  };
}

/** Loads an automation for a change by this caller, and refuses one made for another version of it. */
export async function loadChangeable(c: Caller, id: string, read: Pick<AutomationPatch, 'version' | 'rev'>): Promise<AutomationRow> {
  assertAttended(c);
  const row = await loadManageable(c, id);
  assertOwnAgent(c, row);
  if (!isAsRead(read, row)) throw err.conflict('The automation changed meanwhile', (await views([row]))[0]!);
  return row;
}

export async function updateAutomation(actor: Actor, id: string, patch: AutomationPatch): Promise<AutomationView> {
  const c = await callerOf(actor);
  const row = await loadChangeable(c, id, patch);
  // Switching one off or on again changes nothing of what it does.
  if (automationChange(patch) === 'save') assertMaySave(c);
  const { set, switchedOn, changed, rewritten } = await editedAutomation(row, patch);
  const via = await writtenVia(actor);
  await getDb().db.transaction(async (tx) => {
    // A run may have moved the row since; an edit may not.
    const [now] = await tx.select().from(automations).where(eq(automations.id, id)).for('update');
    if (!now || !isAsRead(patch, now) || revOf(now) !== revOf(row)) throw err.conflict('The automation changed meanwhile', null);
    await tx.update(automations).set({ ...set, ...(rewritten ? { changedVia: via } : {}) }).where(eq(automations.id, id));
    const action = patch.enabled !== undefined && patch.enabled !== row.enabled ? (patch.enabled ? 'enabled' : 'disabled') : 'updated';
    await writeActivity(tx, {
      entityType: 'agent_automation', entityId: id, action, actorId: actor.userId, actorType: actor.actorType,
      before: snapshot(row), after: snapshot({ ...row, ...set }),
    });
    if (changed || switchedOn) await announceChange(tx, actor, id, changed ? 'changed' : 'switched_on', via);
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

/** `rev`: delete it as it was read, and not what it has become since. */
export async function deleteAutomation(actor: Actor, id: string, rev?: string): Promise<void> {
  const row = await loadChangeable(await callerOf(actor), id, { rev });
  await getDb().db.transaction(async (tx) => {
    // An edit saved since it was read holds this up, and then refuses it.
    const [now] = await tx.select().from(automations).where(eq(automations.id, id)).for('update');
    if (!now) throw err.notFound('Automation not found');
    if (!isAsRead({ rev }, now)) throw err.conflict('The automation changed meanwhile', null);
    await tx.delete(automations).where(eq(automations.id, id));
    await writeActivity(tx, { entityType: 'agent_automation', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType, before: snapshot(row) });
  });
  // Once it is gone nothing starts another run of it.
  await cancelActiveRun(id, 'automation deleted');
}

/* ─────────────────────────── Starting a run ─────────────────────────── */

type Refusal = Exclude<Admission, { ok: true }>;

type Admission =
  | { ok: true }
  | { ok: false; stop: AutomationStopReason; message: string }
  | { ok: false; skip: string; message: string };

/**
 * Why whoever the automation runs as cannot run it now, or null: it stops
 * for good (R36), or this one run is skipped – the owner's assistant unable
 * to take the turn (switched off, no credential, the month's limit).
 */
export async function identityRefusal(db: DbOrTx, row: Pick<AutomationRow, 'runAs' | 'ownerId' | 'agentUserId'>): Promise<Refusal | null> {
  if (row.runAs === 'me') {
    const [owner] = await db.select({ id: users.id, isActive: users.isActive, roleId: users.roleId }).from(users).where(eq(users.id, row.ownerId));
    if (!owner?.isActive) return { ok: false, stop: 'owner_inactive', message: 'Its owner is no longer active in this workspace' };
    // Every read on the caller's transaction: the ticker holds one connection for its batch.
    if (!(await loadRolePermissions(owner.roleId, db)).has('assistant.use')) {
      return { ok: false, skip: 'no_permission', message: 'Its owner\'s role no longer lets them use the assistant' };
    }
    const refusal = await turnRefusal(owner.id, db);
    return refusal ? { ok: false, skip: refusal.reason, message: refusal.message } : null;
  }
  const [agent] = await db.select({ isActive: users.isActive, enabled: agentProfiles.enabled })
    .from(users).leftJoin(agentProfiles, eq(agentProfiles.userId, users.id)).where(eq(users.id, row.agentUserId ?? ''));
  return agent?.isActive && agent.enabled ? null : { ok: false, stop: 'agent_disabled', message: 'Its agent is disabled' };
}

/**
 * Whether the automation may start a run now, and if not, why:
 * identityRefusal, or one run skipped and counted (R38) – the previous run
 * still going, or the hourly cap.
 */
async function admission(db: DbOrTx, row: AutomationRow, now: Date, opts: { forEvent?: boolean } = {}): Promise<Admission> {
  const refusal = await identityRefusal(db, row);
  if (refusal) return refusal;
  // An event's run is that event's own: it does not wait for the one before.
  if (!opts.forEvent) {
    const [active] = await db.select({ id: agentRuns.id }).from(agentRuns)
      .where(and(eq(agentRuns.automationId, row.id), sql`${agentRuns.eventId} is null`, inArray(agentRuns.status, [...ACTIVE]))).limit(1);
    if (active) return { ok: false, skip: 'busy', message: 'Its previous run is still going' };
  }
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
async function insertRun(
  db: DbOrTx, row: AutomationRow, now: Date, trigger: 'schedule' | 'manual' | 'event', requestedBy: string, event: DomainEvent | null = null,
): Promise<string | null> {
  const runId = await insertSubjectRun(db, {
    subject: 'automation', subjectId: row.id, agentUserId: row.runAs === 'me' ? row.ownerId : row.agentUserId!,
    // The brief is written when the run starts (automationRunHooks.start); the
    // row keeps the instruction it was queued for, an event's placeholders filled.
    prompt: event ? fillPlaceholders(row.instruction, event) : row.instruction, trigger, requestedBy, createdAt: now,
    eventId: event?.id ?? null,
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
      const schedule = scheduleOf(row);
      // Only a schedule has slots: an event trigger's next_run_at is cleared, never run.
      if (!schedule) {
        await tx.update(automations).set({ nextRunAt: null }).where(eq(automations.id, row.id));
        continue;
      }
      const nextRunAt = nextScheduledRun(schedule, now, { previousDue: row.nextRunAt });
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

/* ─────────────────────────── Starting on an event ─────────────────────────── */

/**
 * The identity a run of the automation acts as – its owner, or its team
 * agent – with the reach its run's token gets: the role's permissions and
 * the memberships now. Null when that person or agent is no longer active.
 */
export async function runAsActor(row: Pick<AutomationRow, 'runAs' | 'ownerId' | 'agentUserId'>): Promise<Actor | null> {
  const userId = row.runAs === 'me' ? row.ownerId : row.agentUserId;
  if (!userId) return null;
  const [user] = await getDb().db.select().from(users).where(eq(users.id, userId));
  if (!user?.isActive) return null;
  const permissions = await loadRolePermissions(user.roleId);
  return {
    userId: user.id, actorType: user.actorType as Actor['actorType'], roleId: user.roleId, roleName: '', email: user.email, name: user.name,
    locale: user.locale, timezone: user.timezone, readOnly: false, tokenScopes: [...permissions],
    access: await buildAccessContext(user.id, permissions, false, user.actorType),
  };
}

/** The dedupe key of (automation, event or its occurrence) (KTD5), in processed_events beside the consumers' own. */
const dedupeConsumer = (automationId: string) => `automation:${automationId}`;

export interface EventDispatch {
  queued: string[];
  skipped: number;
  stopped: number;
}

/**
 * Start the automations an event triggers (R31, R35, R38, R44), from the
 * `agent_automations` outbox consumer. `audience` is the event's live-stream
 * scope (core/event-audience.ts): an automation whose run-as identity would
 * not hear the event there does not start. Safe to call again with the same
 * event: an automation that has handled it – started, skipped or stopped –
 * does nothing the second time.
 */
export async function startFromEvent(ev: DomainEvent, audience: EventAudience | null, now = new Date()): Promise<EventDispatch> {
  const result: EventDispatch = { queued: [], skipped: 0, stopped: 0 };
  // A run's own writes start nothing: no automation starts itself or another (R44).
  if (ev.originRunId || !audience || !isTriggerEventType(ev.type)) return result;
  const { db } = getDb();
  const candidates = await db.select().from(automations).where(and(
    eq(automations.enabled, true),
    sql`${automations.trigger}->>'type' = 'event'`,
    sql`${automations.trigger}->'event'->>'type' = ${ev.type}`,
  )).orderBy(asc(automations.id));
  // One occurrence told to several projects (a pull request of a repository
  // they share) is several events with one occurrence: an automation that
  // hears more than one of them starts once.
  const occurrence = typeof ev.payload.occurrence === 'string' && ev.payload.occurrence ? ev.payload.occurrence : ev.id;
  for (const candidate of candidates) {
    if (!eventMatchesFilters(ev, eventOf(candidate)?.filters)) continue;
    // The identity's reach now; one gone is stopped below, by the admission.
    const actor = await runAsActor(candidate);
    if (actor && !(await actorWouldHear(actor, ev.type, audience))) continue;
    const outcome = await db.transaction(async (tx) => {
      // Once per (automation, occurrence), however often the outbox delivers it.
      const fresh = await tx.insert(processedEvents).values({ consumer: dedupeConsumer(candidate.id), eventId: occurrence })
        .onConflictDoNothing().returning({ eventId: processedEvents.eventId });
      if (!fresh.length) return null;
      // The ticker's lock: the hourly cap is counted by one dispatch at a time.
      const [row] = await tx.select().from(automations).where(eq(automations.id, candidate.id)).for('update');
      if (!row?.enabled) return null;
      // As it is now: an edit since it was picked may have given it another event.
      const event = eventOf(row);
      if (event?.type !== ev.type || !eventMatchesFilters(ev, event.filters)) return null;
      const admitted = await admission(tx, row, now, { forEvent: true });
      if (!admitted.ok && 'stop' in admitted) {
        await tx.update(automations).set({ enabled: false, stoppedReason: admitted.stop }).where(eq(automations.id, row.id));
        await writeActivity(tx, { entityType: 'agent_automation', entityId: row.id, action: 'stopped', actorId: null, actorType: 'system', diff: { reason: admitted.stop } });
        return 'stopped' as const;
      }
      // Anybody can open a pull request from a fork, and the run acts with a
      // member's or an agent's access: it starts only where that was allowed.
      if (isForkEvent(ev) && !event.forks) {
        await recordSkip(tx, row.id, now, 'fork');
        return 'skipped' as const;
      }
      const runId = admitted.ok ? await insertRun(tx, row, now, 'event', row.ownerId, ev) : null;
      if (!runId) {
        await recordSkip(tx, row.id, now, admitted.ok ? 'busy' : admitted.skip);
        return 'skipped' as const;
      }
      return runId;
    });
    if (outcome === 'stopped') result.stopped++;
    else if (outcome === 'skipped') result.skipped++;
    else if (outcome) result.queued.push(outcome);
  }
  for (const id of result.queued) await announceQueuedRun(id, 'event');
  if (result.queued.length || result.skipped || result.stopped) logger.info({ ...result, eventId: ev.id, type: ev.type }, 'automations started by an event');
  return result;
}

/** "Run now" (R39): a run outside the schedule, which stays as it is. */
export async function runNow(actor: Actor, id: string): Promise<{ runId: string }> {
  const c = await callerOf(actor);
  await loadChangeable(c, id, {});
  const { db } = getDb();
  const now = new Date();
  const runId = await db.transaction(async (tx) => {
    // The ticker's lock: a Run now and a due slot never start two runs at once.
    const [row] = await tx.select().from(automations).where(eq(automations.id, id)).for('update');
    if (!row) throw err.notFound('Automation not found');
    // Its instruction is about the event that starts it: without one there is nothing for it to work on.
    if (eventOf(row)) throw err.domain('It starts when its event happens in the workspace; it has no Run now.');
    const admitted = await admission(tx, row, now);
    if (!admitted.ok) throw err.domain(`It cannot run now: ${admitted.message}.`, 'stop' in admitted ? { stop: admitted.stop } : { skip: admitted.skip });
    const queued = await insertRun(tx, row, now, 'manual', c.personId);
    if (!queued) throw err.domain('It cannot run now: its previous run is still going.', { skip: 'busy' });
    await writeActivity(tx, { entityType: 'agent_automation', entityId: id, action: 'run_now', actorId: actor.userId, actorType: actor.actorType, diff: { runId: queued } });
    return queued;
  });
  await announceQueuedRun(runId, 'manual');
  return { runId };
}

/* ─────────────────────────── Run history ─────────────────────────── */

/** One of ordi's own words for how a run ended ("timeout", "max_budget"): any other error may be what the model wrote last. */
const ERROR_CODE = /^\w+$/;

/** `reads`: whether the caller may read what the run wrote; without it the report, and an error that may quote it, stay out and the view says so. */
export function runView(r: RunRow, reads = true): AutomationRunView {
  const quoted = !!r.error && !ERROR_CODE.test(r.error);
  const usage = (r.usage as { durationMs?: number; costUsd?: number }) ?? {};
  return {
    id: r.id, status: r.status, trigger: r.trigger, summary: reads ? r.summary : null,
    ...(!reads && (r.summary || quoted) ? { reportWithheld: true as const, note: REPORT_WITHHELD } : {}), nothingToReport: r.nothingToReport, error: reads || !quoted ? r.error : null,
    createdAt: r.createdAt.toISOString(), startedAt: r.startedAt?.toISOString() ?? null, finishedAt: r.finishedAt?.toISOString() ?? null,
    durationMs: typeof usage.durationMs === 'number' ? usage.durationMs
      : r.startedAt && r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
    costUsd: typeof usage.costUsd === 'number' ? usage.costUsd : null,
  };
}

/** The automation's runs, newest first: status, duration and cost (R39). */
export async function listAutomationRuns(actor: Actor, id: string, limit = 20): Promise<AutomationRunView[]> {
  const c = await callerOf(actor);
  const reads = await mayReadReports(c, await loadManageable(c, id));
  const rows = await getDb().db.select().from(agentRuns).where(eq(agentRuns.automationId, id)).orderBy(desc(agentRuns.createdAt)).limit(limit);
  return rows.map((run) => runView(run, reads));
}

/** One of its runs, however old: an Inbox report may link to one past the newest page. */
export async function getAutomationRun(actor: Actor, id: string, runId: string): Promise<AutomationRunView> {
  const c = await callerOf(actor);
  const reads = await mayReadReports(c, await loadManageable(c, id));
  const [run] = await getDb().db.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.automationId, id)));
  if (!run) throw err.notFound('Run not found');
  return runView(run, reads);
}

/** A run's live log, for whoever manages the automation (R37: the Inbox links here). */
export async function getAutomationRunEvents(actor: Actor, id: string, runId: string, afterSeq: number) {
  const c = await callerOf(actor);
  if (!await mayReadReports(c, await loadManageable(c, id))) throw err.forbidden(REPORT_WITHHELD);
  const [run] = await getDb().db.select({ automationId: agentRuns.automationId }).from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run || run.automationId !== id) throw err.notFound('Run not found');
  return listRunEvents(runId, afterSeq);
}

/* ─────────────────────────── The run's side ─────────────────────────── */

/** What a run needs of its automation: the saved one, or the one being tried (a dry run's own copy). */
type RunAutomation = Pick<AutomationRow, 'name' | 'runAs' | 'ownerId' | 'agentUserId' | 'instruction' | 'trigger' | 'maxTurns' | 'maxRunMinutes'>;

async function automationOf(run: RunRow): Promise<RunAutomation | null> {
  const tried = dryRunSpec(run);
  if (tried) return tried;
  if (!run.automationId) return null;
  const [row] = await getDb().db.select().from(automations).where(eq(automations.id, run.automationId));
  return row ?? null;
}

/** The event a run was started by, for its brief: what happened, to which record, caused by whom. */
async function briefEvent(eventId: string) {
  const { db } = getDb();
  const [ev] = await db.select().from(schema.events).where(eq(schema.events.id, eventId));
  if (!ev) return null;
  const [actor] = ev.actorId ? await db.select({ name: users.name }).from(users).where(eq(users.id, ev.actorId)) : [];
  return {
    type: ev.type as DomainEvent['type'], aggregateType: ev.aggregateType as DomainEvent['aggregateType'], aggregateId: ev.aggregateId,
    payload: (ev.payload as Record<string, unknown>) ?? {}, actorName: actor?.name ?? null,
  };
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
  const dryRun = !!run.dryRun;
  // A dry run is told what a real one is: that its schedule started it.
  const [requester] = !dryRun && run.trigger === 'manual' && run.requestedBy
    ? await db.select({ name: users.name }).from(users).where(eq(users.id, run.requestedBy))
    : [];
  const ownerName = owner?.name ?? 'the owner';
  const event = run.eventId ? await briefEvent(run.eventId) : null;
  const rules = buildAutomationRules({ ownerName, ownerLocale: owner?.locale ?? 'en', agentName: agent?.name ?? null, appUrl: env.appUrl, dryRun });
  // A team agent's standing instructions from its profile apply here too.
  const instructions = agent?.instructions?.trim();
  return {
    prompt: buildAutomationBrief({
      // The instruction as it was when the run was queued: an edit since is the
      // next run's; an event's has its placeholders filled.
      name: row.name, trigger: triggerOf(row), instruction: run.prompt || row.instruction, timeZone: await workspaceTimeZone(), now: new Date(),
      startedBy: event ? { kind: 'event', event } : requester ? { kind: 'manual', personName: requester.name } : { kind: 'schedule' },
    }),
    systemAppend: instructions ? `${rules}\n\nInstructions for ${agent!.name} from the workspace:\n${instructions}` : rules,
  };
}

/** The run ended: the card's last run follows it. Its report is read into the Inbox from the run itself. */
async function automationRunFinished(run: RunRow): Promise<void> {
  // A dry run is nobody's last run.
  if (!run.automationId || run.dryRun) return;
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
