/**
 * Agent automations (plan 2026-11-28-001, U6, R29-R30, R36-R40, KTD5): a
 * saved instruction and a trigger. When it fires, an agent run of the
 * automation starts (agent_runs.subject = 'automation'): as its owner, an
 * assistant turn with their access (a personal automation), or as a team
 * agent with that agent's role and memberships (a team automation).
 *
 * The schedule ticker claims due rows by `next_run_at` with SKIP LOCKED,
 * queues the run and moves `next_run_at` on in one transaction.
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, integer, boolean, jsonb, index, primaryKey } from 'drizzle-orm/pg-core';
import { pk, timestamps, version } from './_shared';
import { users } from './core';

export const agentAutomations = pgTable('agent_automations', {
  id: pk(),
  name: text('name').notNull(),
  /** Who made it: the person a personal automation acts as, and whose Inbox gets every report. */
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** me (a personal automation, as the owner) | agent (a team automation, as agent_user_id). */
  runAs: text('run_as').notNull(),
  agentUserId: text('agent_user_id').references(() => users.id, { onDelete: 'cascade' }),
  instruction: text('instruction').notNull(),
  /** { type: 'schedule', schedule: AutomationSchedule } (packages/shared schemas/automations.ts). */
  trigger: jsonb('trigger').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  maxTurns: integer('max_turns').notNull().default(30),
  maxRunMinutes: integer('max_run_minutes').notNull().default(10),
  maxRunsPerHour: integer('max_runs_per_hour').notNull().default(10),
  /** when_found | always | needs_attention: which reports reach the owner's Inbox (R37). The API saves when_found for a new one unless told otherwise. */
  notify: text('notify').notNull().default('always'),
  /** When the schedule is due next; null when nothing more is scheduled (a `once` that ran). */
  nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  lastRunId: text('last_run_id'),
  lastRunStatus: text('last_run_status'),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  /**
   * Why ordi switched it off (R36): owner_inactive, agent_disabled. Cleared
   * when a person switches it on again.
   */
  stoppedReason: text('stopped_reason'),
  /**
   * What made it, when it was not made by hand in ordi: the name of the client
   * or agent ("ordi assistant", "Claude Code"). changed_via is the same for the
   * last change of its instruction or trigger, and null again after a change
   * by hand.
   */
  createdVia: text('created_via'),
  changedVia: text('changed_via'),
  ...timestamps,
  version: version(),
}, (t) => ({
  dueIdx: index('agent_automations_due_idx').on(t.nextRunAt).where(sql`enabled and next_run_at is not null`),
  ownerIdx: index('agent_automations_owner_idx').on(t.ownerId),
}));

/**
 * Runs that did not start (R38): counted per automation, hour and reason –
 * hourly_cap, busy (the previous run still going), fork (a pull request from
 * a fork, which the automation does not allow), or why the owner's
 * assistant could not take it (assistant_off, turn_limit …).
 */
export const agentAutomationSkips = pgTable('agent_automation_skips', {
  automationId: text('automation_id').notNull().references(() => agentAutomations.id, { onDelete: 'cascade' }),
  hour: timestamp('hour', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  count: integer('count').notNull().default(0),
}, (t) => ({
  pk: primaryKey({ columns: [t.automationId, t.hour, t.reason] }),
}));
