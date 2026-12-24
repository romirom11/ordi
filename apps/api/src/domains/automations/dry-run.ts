/**
 * Trying an automation out (plan 2026-12-24-003, R24): a real run of it, on
 * today's data, that changes nothing. Reads run; every call that would change
 * something is recorded, and the person sees the list beside the report the
 * run would have sent.
 *
 * Where nothing being changed is held:
 * - the MCP endpoint swaps every tool that is not a read for one that records
 *   the call (packages/mcp/src/dry-run.ts), and its client sends only reads;
 * - the connector gateway runs only tools their connector marks read-only;
 * - the API refuses the run's token on every request that could change
 *   something, whatever sent it (core/auth.ts).
 *
 * A dry run is an `automation` run with an automation_id of its own, which
 * names no automation: it takes no slot of the automation's, is counted in
 * none of its limits, history or last run, and the Inbox, which joins reports
 * to their automation, never has it. It counts towards the month's limits of
 * the person it runs as, as any run does. Its row keeps the automation as it
 * was tried (AutomationDryRunSpec).
 *
 * Only the person who started one reads it: a team agent's dry run shows
 * what that agent sees, to somebody who may run it anyway.
 */
import { getDb, schema, eq, and, desc, inArray, isNull, isNotNull, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  AGENT_RUN_ACTIVE_STATUSES, eventMatchesFilters, fillPlaceholders, isForkEvent, sameAutomationVersion,
  type AutomationDryRunInput, type AutomationDryRunSpec, type AutomationDryRunView, type AutomationEvent, type AutomationMatchingEvent, type AutomationMatchingEventsInput,
  type AutomationTrigger, type AutomationVersion, type DomainEvent,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { actorWouldHear, eventAudience } from '../../core/event-audience';
import { announceQueuedRun, finishRun, insertSubjectRun, revokeRunToken, type RunRow } from '../agents/runs';
import { recordRunEvent } from '../agents/run-events';
import { dryRunSpec } from '../agents/dry-run-calls';
import { readerScope } from '../agents/proposal-summary';
import { describeCalls, describeEventRecord } from './dry-run-view';
import {
  assertPlaceholders, assertTeamAgent, identityRefusal, loadManageable, runAsActor, runView, triggerOf, withZone, workspaceTimeZone,
} from './service';
import { assertAttended, assertMayTry, assertMayTryAs, assertNotMessenger, assertOwnAgent, assertRight, callerOf, personBehind, type Caller } from './access';

const { agentDryRunCalls, agentProfiles, agentRuns, events, users } = schema;

type EventRow = typeof events.$inferSelect;
type Identity = Pick<AutomationDryRunSpec, 'runAs' | 'ownerId' | 'agentUserId'>;

/** How many matching events a person picks from. */
const EVENTS_SHOWN = 10;
/** They are looked for newest first, this many at a time, and this far back: past any number the person may not hear of. */
const EVENTS_PAGE = 200;
const EVENTS_READ = 10_000;

/* ─────────────────────────── What is tried ─────────────────────────── */

/** Who a new automation of this caller's would run as, checked as saving it would be. */
async function draftIdentity(c: Caller, draft: { runAs: 'me' | 'agent'; agentUserId?: string | null }): Promise<Identity> {
  assertRight(c, draft.runAs === 'me' ? 'assistant.use' : 'agents.manage');
  const identity = { runAs: draft.runAs, agentUserId: draft.runAs === 'me' ? null : draft.agentUserId ?? '' };
  assertOwnAgent(c, identity);
  if (identity.agentUserId !== null) await assertTeamAgent(identity.agentUserId);
  return { ...identity, ownerId: c.kind === 'team_agent' ? await personBehind(c) : c.personId };
}

async function specOf(c: Caller, input: AutomationDryRunInput): Promise<AutomationDryRunSpec> {
  const saved = input.automationId ? await loadManageable(c, input.automationId) : null;
  if (saved) assertOwnAgent(c, saved);
  const { draft } = input;
  // Who a saved automation runs as is fixed, and its report stays its owner's.
  const identity: Identity = saved ? { runAs: saved.runAs as Identity['runAs'], ownerId: saved.ownerId, agentUserId: saved.agentUserId } : await draftIdentity(c, draft!);
  const trigger: AutomationTrigger = !draft ? triggerOf(saved!)
    : draft.event ? { type: 'event', event: draft.event } : { type: 'schedule', schedule: withZone(draft.schedule!, await workspaceTimeZone()) };
  const instruction = draft?.instruction ?? saved!.instruction;
  assertPlaceholders(instruction, trigger.type === 'event' ? trigger.event : null);
  const [profile] = identity.agentUserId
    ? await getDb().db.select({ asks: agentProfiles.confirmIrreversible }).from(agentProfiles).where(eq(agentProfiles.userId, identity.agentUserId))
    : [];
  return {
    ...identity, automationId: saved?.id ?? null, instruction, trigger,
    name: (draft ? draft.name : saved!.name) || saved?.name || 'New automation',
    maxTurns: draft?.maxTurns ?? saved!.maxTurns, maxRunMinutes: draft?.maxRunMinutes ?? saved!.maxRunMinutes,
    notify: draft?.notify ?? (saved!.notify as AutomationDryRunSpec['notify']),
    asksFirst: identity.runAs === 'me' || profile?.asks !== false,
  };
}

/* ─────────────────────────── The event it is tried with ─────────────────────────── */

const domainEvent = (row: EventRow): DomainEvent => ({
  id: row.id, type: row.type as DomainEvent['type'], aggregateType: row.aggregateType as DomainEvent['aggregateType'], aggregateId: row.aggregateId,
  payload: (row.payload as Record<string, unknown>) ?? {}, occurredAt: row.occurredAt.toISOString(), actorId: row.actorId,
  actorType: row.actorType as DomainEvent['actorType'], originRunId: row.originRunId,
});

/**
 * Whether the event would have started the automation, for a person who may
 * be told of it: the identity it runs as hears it, as the dispatcher asks
 * (R35), and so does the person trying it. One a run wrote starts nothing (R44).
 */
async function wouldStart(row: EventRow, event: AutomationEvent, listeners: Actor[], answered = new Map<string, boolean>()): Promise<boolean> {
  const ev = domainEvent(row);
  if (ev.type !== event.type || ev.originRunId || !eventMatchesFilters(ev, event.filters)) return false;
  // A pull request from a fork starts only what allows it (startFromEvent).
  if (isForkEvent(ev) && !event.forks) return false;
  const audience = await eventAudience(ev);
  if (!audience) return false;
  // Events of one project have one audience: asked once, however many there are.
  const key = JSON.stringify(audience);
  const known = answered.get(key);
  if (known !== undefined) return known;
  let hears = true;
  for (const listener of listeners) hears &&= await actorWouldHear(listener, ev.type, audience);
  answered.set(key, hears);
  return hears;
}

/** The newest events the automation would have started on. */
async function matchingEvents(actor: Actor, event: AutomationEvent, identity: Identity, limit: number): Promise<EventRow[]> {
  const runsAs = await runAsActor(identity);
  if (!runsAs) return [];
  const listeners = runsAs.userId === actor.userId ? [actor] : [runsAs, actor];
  const out: EventRow[] = [];
  // One occurrence told to several projects is several events: one of them is enough to try with.
  // An event also comes twice when a new one moves the pages while they are read.
  const seen = new Set<string>();
  const answered = new Map<string, boolean>();
  for (let offset = 0; offset < EVENTS_READ; offset += EVENTS_PAGE) {
    const rows = await getDb().db.select().from(events).where(and(
      eq(events.type, event.type), isNull(events.originRunId),
      ...Object.entries(event.filters).map(([k, v]) => sql`${events.payload}->>${k} = ${v}`),
    )).orderBy(desc(events.occurredAt), desc(events.id)).limit(EVENTS_PAGE).offset(offset);
    for (const row of rows) {
      const occurrence = (row.payload as { occurrence?: unknown })?.occurrence;
      const key = typeof occurrence === 'string' && occurrence ? occurrence : row.id;
      if (seen.has(key) || !(await wouldStart(row, event, listeners, answered))) continue;
      seen.add(key);
      if (out.push(row) >= limit) return out;
    }
    if (rows.length < EVENTS_PAGE) break;
  }
  return out;
}

export async function listMatchingEvents(actor: Actor, input: AutomationMatchingEventsInput): Promise<AutomationMatchingEvent[]> {
  const c = await callerOf(actor);
  assertNotMessenger(c);
  const saved = input.automationId ? await loadManageable(c, input.automationId) : null;
  const identity: Identity = saved ? { runAs: saved.runAs as Identity['runAs'], ownerId: saved.ownerId, agentUserId: saved.agentUserId } : await draftIdentity(c, input);
  const rows = await matchingEvents(actor, input.event, identity, EVENTS_SHOWN);
  const ids = [...new Set(rows.map((r) => r.actorId).filter((id): id is string => !!id))];
  const names = ids.length ? await getDb().db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  const scope = readerScope(actor);
  return Promise.all(rows.map(async (r) => ({
    id: r.id, occurredAt: r.occurredAt.toISOString(), actorName: names.find((n) => n.id === r.actorId)?.name ?? null,
    label: await describeEventRecord(actor, domainEvent(r), scope),
  })));
}

/** The event picked, checked again, or the latest one there is. */
async function eventFor(actor: Actor, spec: AutomationDryRunSpec, event: AutomationEvent, eventId: string | undefined): Promise<DomainEvent> {
  if (!eventId) {
    const [latest] = await matchingEvents(actor, event, spec, 1);
    if (!latest) throw err.domain('Nothing like this has happened yet, so there is no event to try it with.', { reason: 'no_event' });
    return domainEvent(latest);
  }
  const [row] = await getDb().db.select().from(events).where(eq(events.id, eventId));
  const runsAs = await runAsActor(spec);
  if (!row || !runsAs || !(await wouldStart(row, event, [runsAs, actor]))) throw err.notFound('That event would not start this automation');
  return domainEvent(row);
}

/* ─────────────────────────── Starting, reading, stopping ─────────────────────────── */

export async function startDryRun(actor: Actor, input: AutomationDryRunInput): Promise<AutomationDryRunView> {
  const c = await callerOf(actor);
  assertAttended(c);
  assertMayTry(c);
  const spec = await specOf(c, input);
  await assertMayTryAs(c, spec);
  const event = spec.trigger.type === 'event' ? await eventFor(actor, spec, spec.trigger.event, input.eventId) : null;
  spec.eventId = event && input.eventId ? input.eventId : null;
  const { db } = getDb();
  const trigger = event ? 'event' : 'manual';
  const runId = await db.transaction(async (tx) => {
    // One at a time for a person: two presses at once are one run.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`automation-dry-run:${actor.userId}`}))`);
    const [active] = await tx.select({ id: agentRuns.id }).from(agentRuns)
      .where(and(eq(agentRuns.requestedBy, actor.userId), isNotNull(agentRuns.dryRun), inArray(agentRuns.status, [...AGENT_RUN_ACTIVE_STATUSES]))).limit(1);
    if (active) throw err.domain('You are already trying an automation. Wait for it, or stop it first.', { reason: 'busy', runId: active.id });
    const refusal = await identityRefusal(tx, spec);
    if (refusal) throw err.domain(`It cannot run now: ${refusal.message}.`, 'stop' in refusal ? { stop: refusal.stop } : { skip: refusal.skip });
    return insertSubjectRun(tx, {
      subject: 'automation', subjectId: ulid(), agentUserId: spec.runAs === 'me' ? spec.ownerId : spec.agentUserId!,
      prompt: event ? fillPlaceholders(spec.instruction, event) : spec.instruction, trigger, requestedBy: actor.userId, eventId: event?.id ?? null, dryRun: spec,
    });
  });
  if (!runId) throw err.domain('It cannot run now.');
  await announceQueuedRun(runId, trigger);
  return getDryRun(actor, runId);
}

async function loadDryRun(actor: Actor, id: string): Promise<{ run: RunRow; spec: AutomationDryRunSpec }> {
  const c = await callerOf(actor);
  assertMayTry(c);
  const [run] = await getDb().db.select().from(agentRuns).where(and(eq(agentRuns.id, id), eq(agentRuns.requestedBy, actor.userId), isNotNull(agentRuns.dryRun)));
  const spec = run && dryRunSpec(run);
  if (!run || !spec) throw err.notFound('Dry run not found');
  // A team agent's shows what the agent sees: only while they may still run it.
  if (!actor.access.permissions.has(spec.runAs === 'me' ? 'assistant.use' : 'agents.manage')) throw err.notFound('Dry run not found');
  await assertMayTryAs(c, spec);
  return { run, spec };
}

export async function getDryRun(actor: Actor, id: string): Promise<AutomationDryRunView> {
  const { run, spec } = await loadDryRun(actor, id);
  const rows = await getDb().db.select().from(agentDryRunCalls).where(eq(agentDryRunCalls.runId, id)).orderBy(agentDryRunCalls.seq);
  const calls = await describeCalls(actor, rows, spec.runAs === 'me');
  const view = runView(run);
  return {
    id: run.id, automationId: spec.automationId, name: spec.name,
    tried: {
      runAs: spec.runAs, agentUserId: spec.agentUserId, instruction: spec.instruction, trigger: spec.trigger,
      maxTurns: spec.maxTurns, maxRunMinutes: spec.maxRunMinutes, notify: spec.notify, eventId: spec.eventId ?? null,
    },
    status: run.status, summary: run.summary, error: run.error === 'cancel requested' ? null : run.error,
    // The Inbox's own rule (core/inbox.routes.ts): a failure, a question and a proposal always arrive.
    wouldReport: spec.notify === 'always' || (spec.notify === 'when_found' && !run.nothingToReport) || ['failed', 'needs_input'].includes(run.status)
      || rows.some((c) => c.approval === 'always'),
    calls, createdAt: view.createdAt, finishedAt: view.finishedAt, durationMs: view.durationMs, costUsd: view.costUsd,
  };
}

/**
 * The person's last dry run of a saved automation as it is now, to come back
 * to: a form's changes that were tried and not saved are another version. With
 * none of this version, the last of any, whose `tried` says it is not this.
 */
export async function latestDryRun(actor: Actor, automationId: string): Promise<AutomationDryRunView | null> {
  const c = await callerOf(actor);
  assertMayTry(c);
  const saved = await loadManageable(c, automationId);
  const runs = await getDb().db.select({ id: agentRuns.id, dryRun: agentRuns.dryRun }).from(agentRuns)
    .where(and(eq(agentRuns.requestedBy, actor.userId), isNotNull(agentRuns.dryRun), sql`${agentRuns.dryRun}->>'automationId' = ${automationId}`))
    .orderBy(desc(agentRuns.createdAt)).limit(20);
  const now = { ...saved, trigger: triggerOf(saved) } as AutomationVersion;
  const run = runs.find((r) => sameAutomationVersion(dryRunSpec(r)!, now)) ?? runs[0];
  return run ? getDryRun(actor, run.id) : null;
}

export async function stopDryRun(actor: Actor, id: string): Promise<AutomationDryRunView> {
  assertAttended(await callerOf(actor));
  const { run } = await loadDryRun(actor, id);
  if (run.status === 'running') {
    // The worker polls for this and aborts; the run ends there.
    await getDb().db.update(agentRuns).set({ error: 'cancel requested' }).where(eq(agentRuns.id, id));
    await recordRunEvent(id, 'status', { status: 'cancel_requested', by: actor.userId });
  } else if ((AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(run.status)) {
    await revokeRunToken(run);
    await finishRun(id, { status: 'cancelled', error: 'Cancelled' });
  }
  return getDryRun(actor, id);
}
