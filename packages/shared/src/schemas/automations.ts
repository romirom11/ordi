/**
 * Agent automations (plan 2026-11-28-001, U6, R29-R30, R42): a saved
 * instruction that ordi starts on a schedule, as its owner (a personal
 * automation, through the assistant) or as a team agent.
 */
import { z } from 'zod';
import { idSchema } from './common';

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

/** What an automation is started by. Event triggers come with U7. */
export type AutomationTrigger = { type: 'schedule'; schedule: AutomationSchedule };

export const AUTOMATION_RUN_AS = ['me', 'agent'] as const;
export type AutomationRunAs = (typeof AUTOMATION_RUN_AS)[number];
export const AUTOMATION_NOTIFY = ['always', 'needs_attention'] as const;
export type AutomationNotify = (typeof AUTOMATION_NOTIFY)[number];

/** R42: conservative by default. */
export const AUTOMATION_DEFAULTS = { maxTurns: 30, maxRunMinutes: 10, maxRunsPerHour: 10 } as const;

const fields = {
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(8000),
  schedule: automationScheduleSchema,
  enabled: z.boolean(),
  maxTurns: z.number().int().min(1).max(200),
  maxRunMinutes: z.number().int().min(1).max(120),
  maxRunsPerHour: z.number().int().min(1).max(60),
  notify: z.enum(AUTOMATION_NOTIFY),
};

export const automationInputSchema = z.object({
  ...fields,
  enabled: fields.enabled.default(true),
  maxTurns: fields.maxTurns.default(AUTOMATION_DEFAULTS.maxTurns),
  maxRunMinutes: fields.maxRunMinutes.default(AUTOMATION_DEFAULTS.maxRunMinutes),
  maxRunsPerHour: fields.maxRunsPerHour.default(AUTOMATION_DEFAULTS.maxRunsPerHour),
  notify: fields.notify.default('always'),
  runAs: z.enum(AUTOMATION_RUN_AS),
  /** The team agent, for runAs = 'agent'. */
  agentUserId: idSchema.nullable().optional(),
}).refine((v) => v.runAs !== 'agent' || !!v.agentUserId, { message: 'Choose the agent a team automation runs as', path: ['agentUserId'] });
export type AutomationInput = z.infer<typeof automationInputSchema>;

/** An edit. Who it runs as is fixed once it exists: a new owner or agent is a new automation. */
export const automationPatchSchema = z.object({
  name: fields.name.optional(),
  instruction: fields.instruction.optional(),
  schedule: fields.schedule.optional(),
  enabled: fields.enabled.optional(),
  maxTurns: fields.maxTurns.optional(),
  maxRunMinutes: fields.maxRunMinutes.optional(),
  maxRunsPerHour: fields.maxRunsPerHour.optional(),
  notify: fields.notify.optional(),
  version: z.number().int(),
});
export type AutomationPatch = z.infer<typeof automationPatchSchema>;
