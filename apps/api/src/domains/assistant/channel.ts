/**
 * An assistant conversation held in a messenger (plan 2026-12-24-006, KD6):
 * an ordinary conversation whose `channel` names the messenger. Its messages
 * from there carry the channel in `meta`, and so does the turn they start:
 * that turn's answer goes back there, a turn started in the app is answered
 * in the app.
 */
import { getDb, schema, eq, and, asc, desc, gt, inArray, isNotNull, isNull, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  MCP_COMPOSED_TEXT_TOOLS, MCP_FINANCE_TOOLS, proposalOutcomeNotice, resultTextWithoutAmounts, textWithoutAmounts, type AssistantPage, type AssistantQuote, type AssistantTurnPart,
} from '@ordi/shared';
import { redactForRun } from '../../core/agent-run-reads';
import { redactPastedSecrets } from '../agents/pasted-secrets';
import type { DbOrTx } from '../agents/runs';
import { skillOf } from './message-skill';

const { assistantConversations: conversations, assistantMessages: messages } = schema;
type MessageRow = typeof messages.$inferSelect;

/** `decidedIn`: where the person made the decision a notice tells of: "app", or a messenger, which is then its channel too. */
interface ChannelMeta { channel?: string; thread?: string | null; messageId?: string; decidedIn?: string; quote?: AssistantQuote }
const metaOf = (m: Pick<MessageRow, 'meta'>): ChannelMeta => (m.meta as ChannelMeta | null) ?? {};

/** The messenger a message came from, or null for the app's. */
export const messageChannel = (m: Pick<MessageRow, 'meta'>): string | null => metaOf(m).channel ?? null;

/** The thread of the messenger's chat it was written in, or null. */
export const messageThread = (m: Pick<MessageRow, 'meta'>): string | null => metaOf(m).thread ?? null;

/** The same, asked of the database: the message came from a messenger. */
export const fromChannel = sql`${messages.meta} ->> 'channel' is not null`;

/** Where in a messenger something is written: a chat itself, or one of its threads. */
export interface ChannelPlace { channel: string; thread: string | null }

/** Asked for in this place. The message a thread hangs on belongs to that thread too. */
export const askedAt = ({ channel, thread }: ChannelPlace) => and(
  sql`${messages.meta} ->> 'channel' = ${channel}`,
  thread === null ? sql`${messages.meta} ->> 'thread' is null` : sql`coalesce(${messages.meta} ->> 'thread', ${messages.meta} ->> 'messageId') = ${thread}`,
);

/** Somebody else's text the person passed on with the message. */
export const messageQuote = (m: Pick<MessageRow, 'meta'>): AssistantQuote | null => metaOf(m).quote ?? null;

/**
 * What waits, as the next turn's parts: the person's words or the skill they
 * run, and what they quote as somebody else's. Each keeps the page it was sent
 * from: "here" in one is not "here" in the next. In a messenger there are no
 * pages: a message that replies to a record's says which, for those sent after
 * it in the same turn too. `withoutSecrets`: for a conversation held in a
 * messenger, where a skill reads as get_skill gives it there, with no password
 * somebody saved in it.
 */
export function turnParts(waiting: MessageRow[], opts: { withoutSecrets?: boolean } = {}): AssistantTurnPart[] {
  let about: AssistantPage | null = null;
  return waiting.flatMap((m): AssistantTurnPart[] => {
    if (m.role === 'notice') return [{ kind: 'notice', text: m.text }];
    const page = (m.page as AssistantPage | null) ?? (messageChannel(m) ? about : null);
    about = page;
    const quote = messageQuote(m);
    const skill = skillOf(m);
    const instruction = skill && opts.withoutSecrets ? redactPastedSecrets(skill.instruction) : skill?.instruction ?? '';
    return [
      ...(quote ? [{ kind: 'quote' as const, page, ...quote }] : []),
      ...(skill ? [{ kind: 'skill' as const, skill: { ...skill, instruction }, text: m.text, page }] : m.text.trim() ? [{ kind: 'message' as const, text: m.text, page }] : []),
    ];
  });
}

/**
 * The waiting messages the next turn takes: those up to the first written
 * elsewhere – in the app, in a messenger, in another thread of it – so a turn
 * is answered in one place. A decision belongs where the
 * person made it, like a message: the reason typed in the app does not go out
 * to a messenger. Any other notice goes with whatever it stands next to.
 */
export function sameOrigin(waiting: MessageRow[]): { taken: MessageRow[]; channel: string | null } {
  const placed = (m: MessageRow) => m.role === 'user' || messageChannel(m) !== null || metaOf(m).decidedIn !== undefined;
  const first = waiting.find(placed);
  const channel = first ? messageChannel(first) : null;
  const thread = first ? messageThread(first) : null;
  const end = waiting.findIndex((m) => placed(m) && (messageChannel(m) !== channel || messageThread(m) !== thread));
  return { taken: end < 0 ? waiting : waiting.slice(0, end), channel };
}

/** The messenger this turn was asked for in, or null when it was started in the app. */
export const turnChannel = async (runId: string): Promise<string | null> => (await turnPlace(runId))?.channel ?? null;

/**
 * The same, with the thread of the chat it was asked for in. Read by the
 * run's conversation, which has an index: run_id has none, and a restricted
 * token asks on every MCP request.
 */
export async function turnPlace(runId: string): Promise<ChannelPlace | null> {
  const [row] = await getDb().db.select({ meta: messages.meta }).from(messages)
    .where(and(sql`${messages.conversationId} = (select r.conversation_id from agent_runs r where r.id = ${runId})`, eq(messages.runId, runId), inArray(messages.role, ['user', 'notice']), sql`${messages.meta} ->> 'channel' is not null`)).limit(1);
  return row ? { channel: messageChannel(row)!, thread: messageThread(row) } : null;
}

export interface ChannelMessage {
  text: string;
  quote: AssistantQuote | null;
  /** The messenger's id of it, where a thread may start under it. */
  messageId?: string;
  /** The record of the bot's message it replies to. */
  about?: AssistantRecordRef | null;
}
type AssistantRecordRef = { entityType: string; entityId: string; label?: string };

/**
 * Messages from a messenger, waiting for the next turn, in the caller's
 * transaction: with the update marked handled, or not at all. `conversationId`
 * null opens a new conversation. The caller queues the turn once it commits.
 */
export async function storeChannelMessages(tx: DbOrTx, input: { ownerId: string; channel: string; thread?: string | null; conversationId: string | null; messages: ChannelMessage[] }): Promise<string> {
  const id = input.conversationId ?? ulid();
  if (!input.conversationId) await tx.insert(conversations).values({ id, ownerId: input.ownerId, channel: input.channel });
  // One statement's rows would share their time, and the thread is read by it.
  const at = Date.now();
  await tx.insert(messages).values(input.messages.map((m, i) => ({
    id: ulid(), conversationId: id, role: 'user', text: m.text, status: 'queued', page: m.about ?? null, createdAt: new Date(at + i),
    meta: { channel: input.channel, ...(input.thread ? { thread: input.thread } : {}), ...(m.messageId ? { messageId: m.messageId } : {}), ...(m.quote ? { quote: m.quote } : {}) },
  })));
  await tx.update(conversations).set({ lastMessageAt: new Date(), archivedAt: null }).where(eq(conversations.id, id));
  return id;
}

/** The person's latest conversation there that was started about this record, if it may go on. */
export async function channelConversationAbout(reader: Pick<DbOrTx, 'select'>, input: { ownerId: string; channel: string; entityId: string }): Promise<string | null> {
  const [row] = await reader.select({ id: conversations.id }).from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId)).where(and(
    eq(conversations.ownerId, input.ownerId), eq(conversations.channel, input.channel), isNull(conversations.channelDetachedAt), sql`${messages.page} ->> 'entityId' = ${input.entityId}`, fromChannel,
  )).orderBy(desc(messages.createdAt)).limit(1);
  return row?.id ?? null;
}

/** The conversation, if a message of this person's from this messenger may still go on in it. */
export async function openChannelConversation(reader: Pick<DbOrTx, 'select'>, input: { id: string; ownerId: string; channel: string }): Promise<{ id: string; lastMessageAt: Date } | null> {
  const [row] = await reader.select({ id: conversations.id, lastMessageAt: conversations.lastMessageAt }).from(conversations).where(and(
    eq(conversations.id, input.id), eq(conversations.ownerId, input.ownerId), eq(conversations.channel, input.channel), isNull(conversations.channelDetachedAt),
  ));
  return row ?? null;
}

/**
 * The messenger reaches these conversations no more: its account was
 * unlinked, or amounts they may hold were switched off. They stay in the app,
 * with their restrictions; what still waited from the messenger is dropped.
 */
export async function detachChannel(tx: DbOrTx, input: { channel?: string; ownerId?: string }): Promise<string[]> {
  const rows = await tx.update(conversations).set({ channelDetachedAt: new Date() }).where(and(
    input.channel ? eq(conversations.channel, input.channel) : isNotNull(conversations.channel),
    ...(input.ownerId ? [eq(conversations.ownerId, input.ownerId)] : []), isNull(conversations.channelDetachedAt),
  )).returning({ id: conversations.id });
  const ids = rows.map((r) => r.id);
  if (ids.length) await dropChannelMessages(tx, ids);
  return ids;
}

/** What waits from a messenger in these conversations never runs. What was written in the app waits on. Answers what was dropped, in order. */
export async function dropChannelMessages(tx: Pick<DbOrTx, 'update'>, conversationIds: string[]): Promise<MessageRow[]> {
  const rows = await tx.update(messages).set({ status: 'cancelled' })
    .where(and(inArray(messages.conversationId, conversationIds), eq(messages.status, 'queued'), fromChannel)).returning();
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * Conversations where a message from this messenger waits and no turn runs: a
 * process stored it and died before the turn was queued. In pages, by id:
 * `after` is the last one of the page before.
 */
export async function strandedChannelConversations(channel: string, olderThan: Date, after = ''): Promise<string[]> {
  const rows = await getDb().db.selectDistinct({ id: messages.conversationId }).from(messages).where(and(
    eq(messages.status, 'queued'), sql`${messages.meta} ->> 'channel' = ${channel}`, gt(messages.conversationId, after),
    sql`${messages.createdAt} < ${olderThan.toISOString()}::timestamptz`,
    sql`not exists (select 1 from agent_runs r where r.conversation_id = ${messages.conversationId} and r.status in ('queued', 'claimed', 'running', 'waiting_quota'))`,
  )).orderBy(asc(messages.conversationId)).limit(20);
  return rows.map((r) => r.id);
}

type Outcome = Parameters<typeof proposalOutcomeNotice>[0];

/** The outcome of a proposal as a messenger's conversation is told it: with no pasted secret, as its tools read (core/agent-run-reads.ts). */
export function outcomeWithoutSecrets(outcome: Outcome): Outcome {
  const clean = <T extends string | null | undefined>(text: T) => (text ? redactPastedSecrets(text) : text) as T;
  return { ...outcome, summary: clean(outcome.summary), result: resultWithoutSecrets(outcome.result), error: clean(outcome.error), reason: clean(outcome.reason) };
}

/** By its fields, as a tool's answer is. One too long to be kept whole (proposals.ts) no longer parses, and is left out. */
function resultWithoutSecrets(result: Outcome['result']): Outcome['result'] {
  if (!result) return result;
  try {
    return JSON.stringify(redactForRun(JSON.parse(result), { everything: true }));
  } catch {
    return /^\s*[{[]/.test(result) ? null : redactPastedSecrets(result);
  }
}

const FINANCE = new Set<string>(MCP_FINANCE_TOOLS);
const COMPOSED = new Set<string>(MCP_COMPOSED_TEXT_TOOLS);

/**
 * The outcome of a proposal as a conversation without amounts is told it: the
 * approved call ran with the person's whole role, so what it returned is
 * cleaned as a tool's result is, and a finance tool's is left out.
 */
export function outcomeWithoutAmounts(tool: string, outcome: Outcome): Outcome {
  const clean = (text: string | null | undefined) => (text ? textWithoutAmounts(text) : text);
  return {
    ...outcome, summary: textWithoutAmounts(outcome.summary), error: clean(outcome.error), reason: outcome.reason,
    result: !outcome.result || FINANCE.has(tool) ? null : resultTextWithoutAmounts(outcome.result, { sentences: COMPOSED.has(tool) }).text,
  };
}
