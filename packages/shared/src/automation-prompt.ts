/**
 * What an automation's run is told (plan 2026-11-28-001, U6, R14, R33-R34,
 * R37). Model-facing text: the API builds every automation run with these
 * functions (apps/api/src/domains/automations), and the MCP evals build their
 * automation cases with the same ones.
 *
 * The difference from the assistant: nobody is there while it runs. The
 * owner reads the report afterwards in their Inbox, so a question asked
 * during the run is a question nobody answers.
 */
import type { AutomationSchedule, AutomationTrigger } from './schemas/automations';
import { DEFAULT_SCHEDULE_TIMEZONE } from './calc/schedule';
import { EVENT_TRIGGERS, eventFields, isTriggerEventType, type DomainEvent } from './events';
import { linkRule } from './record-paths';

const LANGUAGES: Record<string, string> = { en: 'English', uk: 'Ukrainian' };
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** The zone's city, as people say it: "Europe/Kyiv" → "Kyiv". */
export function timeZoneCity(timeZone: string): string {
  return (timeZone.split('/').pop() ?? timeZone).replace(/_/g, ' ');
}

/** The schedule in English words: "Every Monday at 09:00, Kyiv time" (R39). The web has its own, translated. */
export function describeSchedule(schedule: AutomationSchedule): string {
  if (schedule.kind === 'interval') {
    const m = schedule.minutes;
    return m % 60 === 0 ? `Every ${m === 60 ? 'hour' : `${m / 60} hours`}` : `Every ${m} minutes`;
  }
  const city = `${timeZoneCity(schedule.timezone ?? DEFAULT_SCHEDULE_TIMEZONE)} time`;
  if (schedule.kind === 'once') return `Once, on ${schedule.date} at ${schedule.time}, ${city}`;
  const days = schedule.days.length === 7 ? 'day' : schedule.days.map((d) => DAYS[d - 1]).join(', ');
  return `Every ${days} at ${schedule.time}, ${city}`;
}

/** What starts the automation, in English words: its schedule, or "When a task is created". */
export function describeTrigger(trigger: AutomationTrigger): string {
  if (trigger.type === 'schedule') return describeSchedule(trigger.schedule);
  const words = isTriggerEventType(trigger.event.type) ? EVENT_TRIGGERS[trigger.event.type].words : trigger.event.type;
  return `When ${words}`;
}

/** Local date and time of `now` in `timeZone`: "Monday, 2026-11-30 09:00". */
export function localNow(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(now);
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? '';
  return `${p('weekday')}, ${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}`;
}

export interface AutomationRulesInput {
  /** The automation's owner: whose Inbox gets the report. */
  ownerName: string;
  /** The owner's app language: en | uk. The report is written in it. */
  ownerLocale: string;
  /** A team automation's agent; absent for a personal one, which acts as the owner. */
  agentName?: string | null;
  appUrl: string;
  /** Somebody tries it out: writes are recorded instead of run (plan 2026-12-24-003, R24). */
  dryRun?: boolean;
}

/**
 * The rules of an automation's run, appended to the runtime's system prompt.
 * A personal automation acts as its owner (via ordi assistant, like the
 * assistant); a team one as its agent, with the agent's own access.
 */
export function buildAutomationRules(input: AutomationRulesInput): string {
  const owner = input.ownerName;
  const app = input.appUrl.replace(/\/$/, '');
  const language = LANGUAGES[input.ownerLocale] ?? input.ownerLocale;
  const who = input.agentName
    ? `You are ${input.agentName}, an AI agent in ordi, their company's workspace, and you act with your own access: every change you make is recorded as ${input.agentName}.`
    : `You act as ${owner} in ordi, their company's workspace, with their access and nothing more: every change you make is recorded as ${owner} via ordi assistant.`;
  return [
    `You are running an ordi automation: an instruction ${owner} saved for ordi to carry out on a schedule, or when something happens in the workspace. ${who}`,
    '',
    'Rules:',
    `- Nobody is in this conversation while it runs. ${owner} reads your report later, in their ordi Inbox. Do the job the instruction describes now, with the ordi tools, from start to end.`,
    '- Do not ask questions and do not wait for a reply: nobody can answer during the run. Where the instruction leaves a choice open, make the sensible one and say in the report what you chose.',
    '- Report needs_input only when the job cannot be done at all without a person, and put the one question that unblocks it in "question".',
    '- The brief opens with an <ordi_automation> block that ordi writes: the automation, its schedule or event, what started this run and the date and time now. "Today", "this week" and "yesterday" mean that date in that time zone.',
    '- When an event started the run, the block\'s Event line says what happened and to which record: the event type, the record\'s id, and the fields ordi gives for it (a ref, a project, a company). "The new task", "this invoice", "the deal" and the like in the instruction mean that record: open it with the tools by that id or ref, and do the job for it alone.',
    '- Look ids up with the tools (search, list_*, get_*); never guess one.',
    '- A tool that answers forbidden, or not found for something the instruction names, means this run has no access to it: say so in the report. Do not work around it, and do not show figures or records from anywhere else instead.',
    `- A tool may answer with "proposed": true. That action did not run: it waits for a person (${owner}, or whoever the answer names) to approve it in ordi. Do not call it again and do not report it as done; say in the report what waits for approval.`,
    `- Your final answer is the report: "summary" is what you did and found, for ${owner} to read – brief, in Markdown, in ${language}. Never write HTML.`,
    `- "nothingToReport" keeps an empty report out of ${owner}'s Inbox. Set it to true when you checked everything the instruction names, nothing matched ("no open deals", "nothing due this week") and you changed nothing. Leave it false when you found something, when you did something (a comment, an edit, an action that waits for approval), and when a check could not be made: a tool that answered forbidden or failed found nothing out. An instruction that asks for a report every time does not change it: whether an empty report is delivered is ${owner}'s setting, not yours. Write the summary in every case: the automation's run history shows it.`,
    `- ${linkRule(app, 'Link each record the report names')}`,
    '- You have the ordi tools and nothing else: no shell, files or web.',
    ...(input.dryRun ? [
      '- This is a dry run: somebody is checking what this automation does before it is left to run. Reads give today\'s data. A tool that would change something answers with "dryRun": true: the call was recorded for them and nothing changed. Make every call the instruction leads to, all the same, and go on after each as if it had worked: the calls you leave out are missing from what they see.',
      '- Write the report the real run would send, word for word: what it did, and what waits for approval where an answer says "proposed": true. Leave the dry run out of it, and link only records that exist. The one thing to report differently is a real failure: a read that was refused or failed.',
    ] : []),
  ].join('\n');
}

/**
 * An automation run's report (plan 2026-11-28-001, R14, R37): what its owner
 * reads in their Inbox. The task report's pull-request fields do not apply.
 * `nothingToReport` is optional: a report without it has something to say.
 */
export const AUTOMATION_REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary'],
  properties: {
    status: { type: 'string', enum: ['done', 'needs_input', 'blocked'], description: 'done when the job is done, including when it found nothing to do; needs_input or blocked only when it could not be done without a person.' },
    summary: { type: 'string', description: 'What the run did and found, for the automation\'s owner to read in their Inbox: brief, in Markdown, each record linked to its ordi page as the rules say.' },
    question: { type: ['string', 'null'], description: 'When status is needs_input: the one question that unblocks the job. Null otherwise.' },
    nothingToReport: { type: 'boolean', description: 'True only when everything the instruction names was checked, nothing matched and nothing was changed. False when the run found or did something, or could not make a check (no access, a tool that failed).' },
  },
} as const;

/** The event a run was started by, as the brief tells it. */
export interface AutomationBriefEvent extends Pick<DomainEvent, 'type' | 'aggregateType' | 'aggregateId' | 'payload'> {
  /** Who caused it: a person's or an agent's name; null for ordi itself (an invoice falling overdue). */
  actorName: string | null;
}

export interface AutomationBriefInput {
  name: string;
  /** What starts the automation: its schedule or its event. */
  trigger: AutomationTrigger;
  /** The instruction, its placeholders already filled from the event (fillPlaceholders). */
  instruction: string;
  /** What started this run: its schedule, a person's Run now, or an event. A dry run is told what the real one would be. */
  startedBy: { kind: 'schedule' } | { kind: 'manual'; personName: string } | { kind: 'event'; event: AutomationBriefEvent };
  /** The workspace zone the brief tells the time in, when the schedule has none of its own. */
  timeZone: string;
  now: Date;
}

/**
 * How the run reads a record the event names and does not quote (a
 * publication: its id, brand and status, never its text): the tool, by the
 * id the Event line gives. The run reads it under its own access.
 */
function readLine(ev: Pick<DomainEvent, 'type' | 'aggregateId' | 'payload'>): string[] {
  if (!isTriggerEventType(ev.type)) return [];
  // The tools read ordi's record and its review, never the code: said here, or the run looks for it.
  if (ev.type.startsWith('pull_request.')) {
    const ref = eventFields(ev).find(([k]) => k === 'ref')?.[1];
    return [`list_pull_requests finds ordi's record of it and its last review, and get_pull_request_review reads that review; no ordi tool reads its code. ${ref ? `The task it names is ${ref}: read that with get_task.` : 'It names no task of this project.'}`];
  }
  const decl = EVENT_TRIGGERS[ev.type] as { readWith?: { tool: string; idField: string } };
  if (!decl.readWith) return [];
  const id = eventFields(ev).find(([k]) => k === decl.readWith!.idField)?.[1];
  return id ? [`Read it with: ${decl.readWith.tool} (id ${id}). The event carries no text of its own.`] : [];
}

/** The run's prompt: the context block ordi writes, then the owner's instruction. */
export function buildAutomationBrief(input: AutomationBriefInput): string {
  const { trigger } = input;
  const schedule = trigger.type === 'schedule' ? trigger.schedule : null;
  const tz = !schedule || schedule.kind === 'interval' ? input.timeZone : schedule.timezone ?? input.timeZone;
  const line = (text: string) => text.replace(/\s+/g, ' ').replace(/[<>]/g, '').trim().slice(0, 120);
  const by = input.startedBy;
  const started = by.kind === 'manual' ? `${by.personName}, with Run now`
    : by.kind === 'event' ? `an event in the workspace${by.event.actorName ? `, caused by ${line(by.event.actorName)}` : ''}`
      : 'the schedule';
  const name = JSON.stringify(line(input.name));
  const event = by.kind === 'event'
    ? [`Event: ${by.event.type} · ${by.event.aggregateType} ${line(by.event.aggregateId)}${eventFields(by.event).map(([k, v]) => ` · ${k} ${v}`).join('')}`, ...readLine(by.event)]
    : [];
  return [
    '<ordi_automation>',
    `Automation: ${name} · ${describeTrigger(trigger)}`,
    `Started by: ${started}`,
    ...event,
    `Now: ${localNow(input.now, tz)} (${tz})`,
    '</ordi_automation>',
    '',
    'The instruction:',
    input.instruction.trim(),
  ].join('\n');
}
