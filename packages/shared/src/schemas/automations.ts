/**
 * Agent automations (plan 2026-11-28-001, U6, R29-R30, R42): a saved
 * instruction that ordi starts on a schedule, as its owner (a personal
 * automation, through the assistant) or as a team agent.
 */
import { z } from 'zod';
import { idSchema } from './common';
import { EVENT_TRIGGERS, TRIGGER_EVENT_TYPES, filterableFields, isPullRequestTrigger, type TriggerEventType } from '../events';

/** "09:00": a time of day on the 24-hour clock. */
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, 24-hour');
/** An IANA zone ("Europe/Kyiv"). Absent: the workspace's, filled in when the automation is saved. */
const timeZone = z.string().trim().min(1).max(64).refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
    return true;
  } catch {
    return false;
  }
}, 'Not a time zone');

/** The shortest interval (R30): anything more often is a trigger nobody reads the reports of. */
export const AUTOMATION_MIN_INTERVAL_MINUTES = 15;

/**
 * When an automation runs (R30): once at a local date and time; every N
 * minutes; or on days of the week (1 = Monday … 7 = Sunday) at a local time,
 * where daily is every day. Local times are read in `timezone`, so 09:00
 * stays 09:00 across a daylight-saving change.
 */
export const automationScheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'), time: timeOfDay, timezone: timeZone.optional() }),
  z.object({ kind: z.literal('interval'), minutes: z.number().int().min(AUTOMATION_MIN_INTERVAL_MINUTES).max(7 * 24 * 60) }),
  z.object({
    kind: z.literal('weekly'),
    days: z.array(z.number().int().min(1).max(7)).min(1).max(7).transform((d) => [...new Set(d)].sort((a, b) => a - b)),
    time: timeOfDay,
    timezone: timeZone.optional(),
  }),
]);
export type AutomationSchedule = z.infer<typeof automationScheduleSchema>;

/**
 * An event an automation starts on (R31): its type, and optional filters on
 * the fields that type declares filterable (EVENT_TRIGGERS) – the project,
 * the company, the deal stage – each equal to one id. `forks`, for a pull
 * request's events alone: whether one from a fork starts it too. It does not
 * unless this says so, as whoever opened it may be a stranger.
 */
export const automationEventSchema = z.object({
  type: z.enum(TRIGGER_EVENT_TYPES as [TriggerEventType, ...TriggerEventType[]]),
  filters: z.record(idSchema).default({}),
  forks: z.boolean().optional(),
}).superRefine((v, ctx) => {
  if (v.forks !== undefined && !isPullRequestTrigger(v.type)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['forks'], message: 'Only an automation that starts on a pull request can allow forks' });
  }
  const allowed = new Set(filterableFields(v.type).map((f) => f.key));
  for (const key of Object.keys(v.filters)) {
    if (!allowed.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['filters', key], message: `${EVENT_TRIGGERS[v.type].words} has no ${key} to filter on` });
  }
});
export type AutomationEvent = z.infer<typeof automationEventSchema>;

/** What an automation is started by: its schedule, or an event in the workspace (U7). */
export type AutomationTrigger =
  | { type: 'schedule'; schedule: AutomationSchedule }
  | { type: 'event'; event: AutomationEvent };

/** The message the API and the form refuse unknown placeholders with (R32: unknownPlaceholders in events.ts). */
export function unknownPlaceholderMessage(unknown: string[]): string {
  return `Unknown placeholder${unknown.length > 1 ? 's' : ''}: ${unknown.map((p) => `{{${p}}}`).join(', ')}`;
}

export const AUTOMATION_RUN_AS = ['me', 'agent'] as const;
export type AutomationRunAs = (typeof AUTOMATION_RUN_AS)[number];
/**
 * Which runs' reports reach the owner's Inbox: every one (`always`), only one
 * that found or did something (`when_found`), or only one that needs a person
 * (`needs_attention`). A failure, a question and a proposal show under each.
 */
export const AUTOMATION_NOTIFY = ['when_found', 'always', 'needs_attention'] as const;
export type AutomationNotify = (typeof AUTOMATION_NOTIFY)[number];

/** R42: conservative by default. */
export const AUTOMATION_DEFAULTS = { maxTurns: 30, maxRunMinutes: 10, maxRunsPerHour: 10, notify: 'when_found' } as const;

const fields = {
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(8000),
  schedule: automationScheduleSchema,
  event: automationEventSchema,
  enabled: z.boolean(),
  maxTurns: z.number().int().min(1).max(200),
  maxRunMinutes: z.number().int().min(1).max(120),
  maxRunsPerHour: z.number().int().min(1).max(60),
  notify: z.enum(AUTOMATION_NOTIFY),
};

/** Exactly one trigger: a schedule or an event. */
const oneTrigger = (v: { schedule?: unknown; event?: unknown }) => (v.schedule ? 1 : 0) + (v.event ? 1 : 0) === 1;

export const automationInputSchema = z.object({
  ...fields,
  schedule: fields.schedule.optional(),
  event: fields.event.optional(),
  enabled: fields.enabled.default(true),
  maxTurns: fields.maxTurns.default(AUTOMATION_DEFAULTS.maxTurns),
  maxRunMinutes: fields.maxRunMinutes.default(AUTOMATION_DEFAULTS.maxRunMinutes),
  maxRunsPerHour: fields.maxRunsPerHour.default(AUTOMATION_DEFAULTS.maxRunsPerHour),
  notify: fields.notify.default(AUTOMATION_DEFAULTS.notify),
  runAs: z.enum(AUTOMATION_RUN_AS),
  /** The team agent, for runAs = 'agent'. */
  agentUserId: idSchema.nullable().optional(),
}).refine((v) => v.runAs !== 'agent' || !!v.agentUserId, { message: 'Choose the agent a team automation runs as', path: ['agentUserId'] })
  .refine(oneTrigger, { message: 'Give the automation a schedule or an event to start on', path: ['schedule'] });
export type AutomationInput = z.infer<typeof automationInputSchema>;

/** An edit. Who it runs as is fixed once it exists: a new owner or agent is a new automation. */
export const automationPatchSchema = z.object({
  name: fields.name.optional(),
  instruction: fields.instruction.optional(),
  schedule: fields.schedule.optional(),
  event: fields.event.optional(),
  enabled: fields.enabled.optional(),
  maxTurns: fields.maxTurns.optional(),
  maxRunMinutes: fields.maxRunMinutes.optional(),
  maxRunsPerHour: fields.maxRunsPerHour.optional(),
  notify: fields.notify.optional(),
  version: z.number().int(),
}).refine((v) => !(v.schedule && v.event), { message: 'Give the automation a schedule or an event to start on, not both', path: ['schedule'] });
export type AutomationPatch = z.infer<typeof automationPatchSchema>;
