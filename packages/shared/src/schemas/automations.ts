/**
 * Agent automations (plan 2026-11-28-001, U6, R29-R30, R42): a saved
 * instruction that ordi starts on a schedule, as its owner (a personal
 * automation, through the assistant) or as a team agent.
 */
import { z } from 'zod';
import { idSchema } from './common';
import type { McpCallApproval } from '../mcp-tools';
import { EVENT_TRIGGERS, TRIGGER_EVENT_TYPES, filterableFields, isPullRequestTrigger, type EventFilterKind, type TriggerEventType } from '../events';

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

/**
 * How the MCP tools name who an automation runs as: "me" (or nothing) for the
 * person, else the id of a team agent.
 */
export function automationIdentity(runAs: string | undefined): { runAs: AutomationRunAs; agentUserId: string | null } {
  return !runAs || runAs === 'me' ? { runAs: 'me', agentUserId: null } : { runAs: 'agent', agentUserId: runAs };
}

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

/** The bounds of the limits and of an interval, for the schema and for whoever is told them. */
export const AUTOMATION_BOUNDS = { maxTurns: [1, 200], maxRunMinutes: [1, 120], maxRunsPerHour: [1, 60], intervalMinutes: [AUTOMATION_MIN_INTERVAL_MINUTES, 7 * 24 * 60] } as const;

const fields = {
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(8000),
  schedule: automationScheduleSchema,
  event: automationEventSchema,
  enabled: z.boolean(),
  maxTurns: z.number().int().min(AUTOMATION_BOUNDS.maxTurns[0]).max(AUTOMATION_BOUNDS.maxTurns[1]),
  maxRunMinutes: z.number().int().min(AUTOMATION_BOUNDS.maxRunMinutes[0]).max(AUTOMATION_BOUNDS.maxRunMinutes[1]),
  maxRunsPerHour: z.number().int().min(AUTOMATION_BOUNDS.maxRunsPerHour[0]).max(AUTOMATION_BOUNDS.maxRunsPerHour[1]),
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
  /** The row as it was read. A run moves it too, so a change that waits for approval names `rev` instead. */
  version: z.number().int().optional(),
  /** What the automation said when it was read (AutomationView.rev): only an edit changes it. */
  rev: z.string().min(1).max(64).optional(),
}).refine((v) => !(v.schedule && v.event), { message: 'Give the automation a schedule or an event to start on, not both', path: ['schedule'] })
  .refine((v) => v.version !== undefined || !!v.rev, { message: 'Say which version you read: version or rev', path: ['version'] });
export type AutomationPatch = z.infer<typeof automationPatchSchema>;

/* ─────────────────────────── Trying it out ─────────────────────────── */

/**
 * "Try it" (plan 2026-12-24-003, R24): a dry run of a saved automation, or of
 * the form as it stands (`draft`, which wins over what is saved). Of a saved
 * one, who it runs as is the automation's, whatever the draft says. For an
 * event automation `eventId` is one of its matching events; without it, the
 * latest.
 */
export const automationDryRunSchema = z.object({
  automationId: idSchema.optional(),
  draft: z.object({
    /** Not named yet is no reason not to try it. */
    name: z.string().trim().max(120).default(''),
    instruction: fields.instruction,
    schedule: fields.schedule.optional(),
    event: fields.event.optional(),
    maxTurns: fields.maxTurns.default(AUTOMATION_DEFAULTS.maxTurns),
    maxRunMinutes: fields.maxRunMinutes.default(AUTOMATION_DEFAULTS.maxRunMinutes),
    notify: fields.notify.default(AUTOMATION_DEFAULTS.notify),
    runAs: z.enum(AUTOMATION_RUN_AS).default('me'),
    agentUserId: idSchema.nullable().optional(),
  }).refine(oneTrigger, { message: 'Give the automation a schedule or an event to start on', path: ['schedule'] }).optional(),
  eventId: idSchema.optional(),
}).refine((v) => !!v.automationId || !!v.draft, { message: 'Name an automation, or say what to try', path: ['draft'] })
  .refine((v) => !!v.automationId || v.draft?.runAs !== 'agent' || !!v.draft?.agentUserId, { message: 'Choose the agent a team automation runs as', path: ['draft', 'agentUserId'] });
export type AutomationDryRunInput = z.infer<typeof automationDryRunSchema>;

/** The recent events an automation would have started on, to try it with one. */
export const automationMatchingEventsSchema = z.object({
  automationId: idSchema.optional(),
  event: automationEventSchema,
  runAs: z.enum(AUTOMATION_RUN_AS).default('me'),
  agentUserId: idSchema.nullable().optional(),
});
export type AutomationMatchingEventsInput = z.infer<typeof automationMatchingEventsSchema>;

/** The automation as it was tried, kept with the run (agent_runs.dry_run). */
export interface AutomationDryRunSpec {
  /** The saved automation, when it is one. */
  automationId: string | null;
  name: string;
  runAs: AutomationRunAs;
  /** Whose Inbox a real run's report would reach. */
  ownerId: string;
  agentUserId: string | null;
  instruction: string;
  trigger: AutomationTrigger;
  maxTurns: number;
  maxRunMinutes: number;
  notify: AutomationNotify;
  /** Whether a real run's irreversible calls wait for a person's approval. */
  asksFirst: boolean;
  /** The event the person picked to try it with; null for the latest one there was. */
  eventId?: string | null;
}

/** What makes one version of an automation: a result belongs to exactly this, and its name is no part of it. */
export type AutomationVersion = Pick<AutomationDryRunSpec, 'runAs' | 'agentUserId' | 'instruction' | 'trigger' | 'maxTurns' | 'maxRunMinutes' | 'notify'>;

/** What it starts on, its keys and days in one order and its time zone left out. */
function startsOn(trigger: AutomationTrigger): unknown[] {
  if (trigger.type === 'event') return [trigger.event.type, Object.entries(trigger.event.filters).filter(([, v]) => v).sort(([a], [b]) => (a < b ? -1 : 1)), !!trigger.event.forks];
  const { schedule: s } = trigger;
  return s.kind === 'interval' ? [s.kind, s.minutes] : s.kind === 'once' ? [s.kind, s.date, s.time] : [s.kind, [...s.days].sort(), s.time];
}

/** Whether two are the same version. A time zone not chosen yet is the workspace's, so only two named ones can differ. */
export function sameAutomationVersion(a: AutomationVersion, b: AutomationVersion): boolean {
  const key = (v: AutomationVersion) =>
    JSON.stringify([v.runAs, v.agentUserId ?? null, v.instruction.trim(), v.maxTurns, v.maxRunMinutes, v.notify, startsOn(v.trigger)]);
  const zone = ({ trigger: x }: AutomationVersion) => (x.type === 'schedule' && x.schedule.kind !== 'interval' ? x.schedule.timezone : undefined);
  const [za, zb] = [zone(a), zone(b)];
  return key(a) === key(b) && (!za || !zb || za === zb);
}

/** An event an automation can be tried with, as its person reads it. */
export interface AutomationMatchingEvent {
  id: string;
  occurredAt: string;
  /** Who caused it; null for ordi itself. */
  actorName: string | null;
  /** The record it is about, by a name the reader may see; null when it has none. */
  label: string | null;
}

/** One thing a real run would have done. */
export interface DryRunCallView {
  id: string;
  seq: number;
  /** The tool's name: an ordi tool's, or the connector's own. */
  tool: string;
  /** The connector's slug, for a connector's tool. */
  connector: string | null;
  approval: McpCallApproval;
  /** A real run would be refused it: a run of an automation changes no automation. */
  refused?: true;
  /**
   * The record it is about. `label` null: one the call names and the reader
   * cannot open, or that is not there. The whole null: it names none.
   */
  target: { label: string | null; context: string | null; link: string | null } | null;
  /** What it would become, by name: the status, the stage, the people ("+Olena, −Marko" for a change to them). */
  becomes: string | null;
  /** The start of the text it would write. */
  text: string | null;
  /** Everything it was called with; null where that is not the reader's to see. */
  arguments: Record<string, unknown> | null;
}

export interface AutomationDryRunView {
  id: string;
  automationId: string | null;
  name: string;
  /** What was tried: the result is of this version, with this event, and of nothing else. */
  tried: AutomationVersion & { eventId: string | null };
  status: string;
  /** The report a real run would have sent. */
  summary: string | null;
  error: string | null;
  /** Whether that report would reach the owner's Inbox under the automation's own setting. */
  wouldReport: boolean;
  calls: DryRunCallView[];
  createdAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  costUsd: number | null;
}

/* ─────────────────────────── Over MCP ─────────────────────────── */

/** What an owner is told a client or an agent did with their automation. */
export const AUTOMATION_CHANGES = ['created', 'changed', 'switched_on'] as const;
export type AutomationChange = (typeof AUTOMATION_CHANGES)[number];

/** What a new automation can choose from, for this caller (GET /automations/options). */
export interface AutomationOptions {
  /** Local times without a zone of their own are read in it. */
  timeZone: string;
  /** Who one of this caller's may run as: "me", or a team agent by id. */
  runAs: { id: string; name: string }[];
  events: { type: TriggerEventType; words: string; filters: { key: string; kind: EventFilterKind }[]; placeholders: string[]; forks: boolean }[];
  limits: { maxTurns: AutomationLimit; maxRunMinutes: AutomationLimit; maxRunsPerHour: AutomationLimit; intervalMinutes: { min: number; max: number } };
  notify: { default: AutomationNotify; options: readonly AutomationNotify[] };
}
export interface AutomationLimit { min: number; max: number; default: number }

/** An automation that waits for approval, as the person who decides reads it: all it will do, when, and as whom. */
export interface AutomationProposalView {
  name: string;
  instruction: string;
  trigger: AutomationTrigger;
  /** Its event's filters by name; `name` null for a record the reader cannot open. */
  filters: { kind: EventFilterKind; name: string | null }[];
  runAs: AutomationRunAs;
  /** Whose access it runs with. */
  runsAsName: string;
  enabled: boolean;
  maxTurns: number;
  maxRunMinutes: number;
  maxRunsPerHour: number;
  notify: AutomationNotify;
  /** For a change: the fields that become something else. */
  changes: string[];
}
