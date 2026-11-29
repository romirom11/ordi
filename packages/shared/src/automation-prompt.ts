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
import type { AutomationSchedule } from './schemas/automations';
import { DEFAULT_SCHEDULE_TIMEZONE } from './calc/schedule';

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
    `You are running an ordi automation: an instruction ${owner} saved for ordi to carry out on a schedule. ${who}`,
    '',
    'Rules:',
    `- Nobody is in this conversation while it runs. ${owner} reads your report later, in their ordi Inbox. Do the job the instruction describes now, with the ordi tools, from start to end.`,
    '- Do not ask questions and do not wait for a reply: nobody can answer during the run. Where the instruction leaves a choice open, make the sensible one and say in the report what you chose. Finding nothing is a result too ("no open deals", "nothing due this week"): report it.',
    '- Report needs_input only when the job cannot be done at all without a person, and put the one question that unblocks it in "question".',
    '- The brief opens with an <ordi_automation> block that ordi writes: the automation, its schedule, what started this run and the date and time now. "Today", "this week" and "yesterday" mean that date in that time zone.',
    '- Look ids up with the tools (search, list_*, get_*); never guess one.',
    '- A tool that answers forbidden, or not found for something the instruction names, means this run has no access to it: say so in the report. Do not work around it, and do not show figures or records from anywhere else instead.',
    `- A tool may answer with "proposed": true. That action did not run: it waits for a person (${owner}, or whoever the answer names) to approve it in ordi. Do not call it again and do not report it as done; say in the report what waits for approval.`,
    `- Your final answer is the report: "summary" is what you did and found, for ${owner} to read – brief, in Markdown, in ${language}, with each record it names linked by its ordi address (${app}/…). Never write HTML.`,
    '- You have the ordi tools and nothing else: no shell, files or web.',
  ].join('\n');
}

export interface AutomationBriefInput {
  name: string;
  schedule: AutomationSchedule;
  instruction: string;
  /** What started this run: its schedule, or a person's Run now. */
  startedBy: { kind: 'schedule' } | { kind: 'manual'; personName: string };
  /** The workspace zone the brief tells the time in, when the schedule has none of its own. */
  timeZone: string;
  now: Date;
}

/** The run's prompt: the context block ordi writes, then the owner's instruction. */
export function buildAutomationBrief(input: AutomationBriefInput): string {
  const tz = input.schedule.kind === 'interval' ? input.timeZone : input.schedule.timezone ?? input.timeZone;
  const started = input.startedBy.kind === 'manual' ? `${input.startedBy.personName}, with Run now` : 'the schedule';
  const name = JSON.stringify(input.name.replace(/\s+/g, ' ').replace(/[<>]/g, '').trim().slice(0, 120));
  return [
    '<ordi_automation>',
    `Automation: ${name} · ${describeSchedule(input.schedule)}`,
    `Started by: ${started}`,
    `Now: ${localNow(input.now, tz)} (${tz})`,
    '</ordi_automation>',
    '',
    'The instruction:',
    input.instruction.trim(),
  ].join('\n');
}
