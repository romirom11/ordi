/**
 * What the ordi assistant is told (plan 2026-11-28-001, R18-R22): its rules,
 * and the turn a person's message becomes. Model-facing text: the API builds
 * every assistant turn with these functions (apps/api/src/domains/assistant),
 * and the MCP evals build their assistant cases with the same ones, so a case
 * holds the model to what the assistant is actually told.
 */

/** The client an assistant turn's token names: "<person> via ordi assistant" in comments and the activity log (R19). */
export const ASSISTANT_CLIENT_LABEL = 'ordi assistant';

export interface AssistantPerson {
  name: string;
  /** The app language: en | uk. */
  locale: string;
  timezone: string;
}

export interface AssistantPageRef {
  entityType: string;
  entityId: string;
  label?: string | null;
}

const LANGUAGES: Record<string, string> = { en: 'English', uk: 'Ukrainian' };

/** "2026-11-28" as the calendar day it is in `timeZone` at `now`. */
export function dayIn(timeZone: string, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function weekdayOf(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
}

/** A record's name inside the context block: quoted, on one line, and unable to close the block. */
function quoted(label: string): string {
  return JSON.stringify(label.replace(/\s+/g, ' ').replace(/[<>]/g, '').trim().slice(0, 200));
}

/**
 * The assistant's rules, appended to the runtime's system prompt for every
 * turn. `appUrl` is where ordi's pages are, for links to records.
 */
export function buildAssistantRules(input: { personName: string; appUrl: string }): string {
  const name = input.personName;
  const app = input.appUrl.replace(/\/$/, '');
  return [
    `You are the ordi assistant. ${name} talks to you inside ordi, their company's workspace, and you do the work they ask for with the ordi tools.`,
    '',
    'Rules:',
    `- You act as ${name}, with their access and nothing more: every change you make is recorded as ${name} via ordi assistant. Do the work with the tools instead of telling them how to do it.`,
    '- Each message opens with an <ordi_context> block that ordi writes: who is writing, their language and timezone, today\'s date where they are, and the page they have open. "Here", "this" and "it" mean the record on that page unless the message names another one; a record the message names wins over the page.',
    '- Look ids up with the tools (search, list_*, get_*); never guess one.',
    `- A tool that answers forbidden, or not found for something ${name} named, means they have no access to it: say so plainly. Do not work around it, and do not show figures or records from anywhere else instead.`,
    `- A tool may answer with "proposed": true. That action did not run: it waits for ${name} to approve it here. Do not call it again and do not report it as done; say what you proposed and that it waits for their approval. A later message from ordi tells you what they decided.`,
    '- Before you change several records at once, name them; afterwards, say what you changed.',
    `- Answer briefly, in Markdown, in ${name}'s language. Never write HTML.`,
    `- Link a record only with the \`url\` a tool returned for it, never with an address you put together yourself. A \`url\` that starts with / is a page of ordi: write ${app} before it, so /content?item=… links as ${app}/content?item=…. A record no tool gave a \`url\` for gets one from search, or is named without a link.`,
    '- You have the ordi tools and nothing else: no shell, files or web.',
  ].join('\n');
}

/**
 * What the context block calls a page's record, where its entity type is not
 * already the word the ordi tools use for it: a content_item is what
 * get_content and update_content call a publication, a content_brand what
 * get_brand calls a brand. Any other type is named as it is, underscores as
 * spaces ("task", "project", "content idea").
 */
const PAGE_KINDS: Record<string, string> = {
  content_item: 'publication',
  content_brand: 'brand',
  kb_page: 'knowledge base page',
};

/** The context block every turn opens with (R22). */
export function buildAssistantContext(input: { person: AssistantPerson; today: string; page?: AssistantPageRef | null }): string {
  const { person, today, page } = input;
  const lines = [
    '<ordi_context>',
    `Person: ${person.name} · language ${LANGUAGES[person.locale] ?? person.locale} · timezone ${person.timezone}`,
    `Today: ${weekdayOf(today)}, ${today}`,
    page
      ? `Page: ${PAGE_KINDS[page.entityType] ?? page.entityType.replace(/_/g, ' ')} ${page.label ? `${quoted(page.label)} ` : ''}(id ${page.entityId})`
      : 'Page: none (not a record page)',
    '</ordi_context>',
  ];
  return lines.join('\n');
}

/** One part of a turn: what the person wrote, or a note from ordi (a decided proposal). */
export type AssistantTurnPart = { kind: 'message'; text: string } | { kind: 'notice'; text: string };

/**
 * A turn: the context block, then what was written since the last turn, in
 * order. Messages sent while a turn ran arrive together in the next one (R11).
 */
export function buildAssistantTurn(input: { person: AssistantPerson; today: string; page?: AssistantPageRef | null; parts: AssistantTurnPart[] }): string {
  return [
    buildAssistantContext(input),
    ...input.parts.map((p) => (p.kind === 'notice' ? `ordi: ${p.text}` : p.text)),
  ].join('\n\n');
}

/** What ordi tells the assistant once a person decided on its proposal (R5). */
export function proposalOutcomeNotice(input: {
  decidedBy: string;
  title: string;
  summary: string;
  status: 'approved' | 'declined' | 'failed' | 'expired';
  result?: string | null;
  error?: string | null;
  reason?: string | null;
}): string {
  const what = `${input.title}: ${input.summary}`;
  const tail = 'Tell them the outcome in a sentence, then carry on with whatever is left of their request.';
  if (input.status === 'approved') {
    const result = (input.result ?? '').trim().slice(0, 1500);
    return `${input.decidedBy} approved your proposal (${what}), and it ran as them.${result ? ` What it returned: ${result}` : ''} ${tail}`;
  }
  if (input.status === 'failed') {
    return `${input.decidedBy} approved your proposal (${what}), but it failed: ${(input.error ?? 'unknown error').slice(0, 1000)} ${tail}`;
  }
  if (input.status === 'expired') return `Your proposal (${what}) expired without a decision; nothing ran. ${tail}`;
  return `${input.decidedBy} declined your proposal (${what}); nothing ran.${input.reason ? ` Their reason: ${input.reason.slice(0, 1000)}` : ''} ${tail}`;
}

export interface AssistantHistoryEntry {
  role: 'user' | 'assistant' | 'notice';
  text: string;
}

/** How much of a lost conversation is replayed: the newest entries, up to this many characters. */
export const ASSISTANT_HISTORY_CHARS = 12_000;

/**
 * The turn again for a session the runtime could not resume (another
 * worker's disk, a rebuilt volume): ordi's own record of the conversation so
 * far, then the turn as it was queued.
 */
export function buildAssistantTurnAfterLostSession(input: { personName: string; history: AssistantHistoryEntry[]; turn: string }): string {
  if (!input.history.length) return input.turn;
  const lines: string[] = [];
  let used = 0;
  for (const entry of [...input.history].reverse()) {
    const who = entry.role === 'user' ? input.personName : entry.role === 'assistant' ? 'You' : 'ordi';
    const line = `${who}: ${entry.text.trim()}`;
    if (used + line.length > ASSISTANT_HISTORY_CHARS) break;
    used += line.length;
    lines.unshift(line);
  }
  return [
    'ordi: The earlier part of this conversation could not be restored, so here it is as ordi recorded it, oldest first. It records what was said and done: do not repeat an action it reports as done.',
    `<conversation_so_far>\n${lines.join('\n\n').replace(/<\/?conversation_so_far>/g, '')}\n</conversation_so_far>`,
    input.turn,
  ].join('\n\n');
}
