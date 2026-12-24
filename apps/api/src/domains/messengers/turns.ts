/**
 * The assistant's turns seen from the messenger they were asked for in
 * (plan 2026-12-24-006, R11, KTD7): the answer goes back there, "typing"
 * shows meanwhile, and a turn whose person lost access never starts.
 */
import { getDb, schema, eq, and, desc, inArray, isNull, sql } from '@ordi/db';
import { assistantRefusalText } from '@ordi/shared';
import { env } from '../../env';
import type { ChannelAnswer, ChannelHooks, ChannelRefused } from '../assistant/channel-hooks';
import { openChannelConversation } from '../assistant/channel';
import type { DbOrTx } from '../agents/runs';
import type { OutboundText } from './adapter';
import { APPROVALS_AT_ONCE, enqueueApprovals } from './approval-message';
import { enqueue, line } from './outbox';
import { adapterOf, conversationLink, linkOfPerson, liveConnection, personWithAccess, tokenOf, wakeMessengers, type ConnectionRow } from './store';
import { botLocale, say } from './words';

const { agentRuns, agentProposals, assistantMessages, assistantConversations, messengerLinks, messengerMessages, users } = schema;

/** Why this person may no longer ask or be answered there, or null (R14). */
async function accessRefusal(channel: string, ownerId: string, conversationId: string): Promise<string | null> {
  const connection = await liveConnection(channel);
  if (!connection) return 'The messenger is not connected';
  if (!await linkOfPerson(connection, ownerId)) return 'The messenger account was unlinked';
  if (!await personWithAccess(ownerId)) return 'The person may no longer use the assistant';
  return await openChannelConversation(getDb().db, { id: conversationId, ownerId, channel }) ? null : 'The conversation is no longer held in the messenger';
}

/**
 * The answer as messages, written with it, and behind it what the turn left
 * for the person to approve, each with its buttons (approvals.ts). Whether
 * they may still be read is asked when they are sent.
 */
async function answered(tx: DbOrTx, channel: string, answer: ChannelAnswer): Promise<void> {
  const connection = await liveConnection(channel, tx);
  const link = connection && await linkOfPerson(connection, answer.ownerId, tx);
  if (!connection || !link) return;
  const [person] = await tx.select({ locale: users.locale }).from(users).where(eq(users.id, answer.ownerId));
  const locale = botLocale(person?.locale);
  const here = conversationLink(answer.conversationId);
  const proposed = await tx.select({ id: agentProposals.id }).from(agentProposals)
    .where(and(eq(agentProposals.runId, answer.run.id), eq(agentProposals.status, 'pending'))).orderBy(agentProposals.createdAt, agentProposals.id);
  const to = { connection, chatId: link.chatId, thread: answer.thread, linkId: link.id, conversationId: answer.conversationId, runId: answer.run.id };
  let texts: OutboundText[] = [];
  // Stopped by the person: they know.
  if (answer.status !== 'cancelled') {
    if (answer.status === 'sent' && answer.text.trim()) texts = adapterOf(channel).render(answer.text, env.appUrl);
    // Failed, empty, or nothing left of it once drawn: silence would read as still working.
    if (!texts.length) texts = line(channel, say(locale, 'failed', { link: here }));
    await enqueue(tx, { ...to, key: `answer:${answer.run.id}`, kind: 'answer', texts });
  }
  const shown = proposed.slice(0, APPROVALS_AT_ONCE);
  await enqueueApprovals(tx, { ...to, proposalIds: shown.map((p) => p.id), part: texts.length });
  if (proposed.length > shown.length) {
    const more = say(locale, 'moreApprovals', { count: String(proposed.length - shown.length), link: here });
    await enqueue(tx, { ...to, key: `approvals:${answer.run.id}`, kind: 'note', texts: line(channel, more), part: texts.length + shown.length });
  }
}

/** What waited behind a turn is not done: said once, in the chat it was written in. */
async function refused(tx: DbOrTx, channel: string, { conversationId, ownerId, messageId, thread, refusal }: ChannelRefused): Promise<void> {
  const connection = await liveConnection(channel, tx);
  const link = connection && await linkOfPerson(connection, ownerId, tx);
  const person = link && await personWithAccess(ownerId, tx);
  if (!connection || !link || !person || !await openChannelConversation(tx, { id: conversationId, ownerId, channel })) return;
  // A decision made here waits for its turn as a notice of ordi's: the person wrote nothing.
  const [last] = await tx.select({ role: assistantMessages.role }).from(assistantMessages).where(eq(assistantMessages.id, messageId));
  const text = say(botLocale(person.locale), last?.role === 'notice' ? 'notContinued' : 'notStarted', { reason: assistantRefusalText(person.locale, refusal) });
  await enqueue(tx, { connection, chatId: link.chatId, thread, linkId: link.id, key: `refused:${messageId}`, kind: 'note', texts: line(channel, text), conversationId });
}

async function approvalThread(channel: string, proposalId: string): Promise<string | null> {
  const [asked] = await getDb().db.select({ thread: messengerMessages.threadId }).from(messengerMessages)
    .where(and(eq(messengerMessages.provider, channel), eq(messengerMessages.proposalId, proposalId))).orderBy(desc(messengerMessages.createdAt)).limit(1);
  return asked?.thread ?? null;
}

export const messengerChannelHooks: ChannelHooks = { accessRefusal, answered, refused, approvalThread, wake: wakeMessengers };

/** The turns asked for there that are not over: whose chat waits, and for what. */
async function openTurns(connection: ConnectionRow) {
  const asked = sql`from assistant_messages m where m.run_id = ${agentRuns.id} and m.meta ->> 'channel' = ${connection.provider}`;
  return getDb().db.select({
    runId: agentRuns.id, status: agentRuns.status, resumesAt: agentRuns.nextAttemptAt, conversationId: assistantConversations.id,
    chatId: messengerLinks.chatId, thread: sql<string | null>`(select m.meta ->> 'thread' ${asked} limit 1)`, linkId: messengerLinks.id, locale: users.locale, timezone: users.timezone,
  }).from(agentRuns)
    .innerJoin(assistantConversations, eq(assistantConversations.id, agentRuns.conversationId))
    .innerJoin(messengerLinks, and(eq(messengerLinks.userId, assistantConversations.ownerId), eq(messengerLinks.provider, connection.provider), eq(messengerLinks.botId, connection.botId)))
    .innerJoin(users, eq(users.id, messengerLinks.userId))
    .where(and(
      eq(assistantConversations.channel, connection.provider), isNull(assistantConversations.channelDetachedAt), eq(users.isActive, true),
      inArray(agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']),
      sql`exists (select 1 ${asked})`,
    )).limit(200);
}

/** Shows "typing" where a turn runs, and says once when it waits for Claude's limit. */
export async function showProgress(connection: ConnectionRow): Promise<void> {
  const turns = await openTurns(connection);
  if (!turns.length) return;
  const token = tokenOf(connection);
  const typing = new Map<string, (typeof turns)[number]>();
  for (const turn of turns) {
    if (turn.status !== 'waiting_quota') { typing.set(`${turn.chatId}/${turn.thread ?? ''}`, turn); continue; }
    if (!turn.resumesAt) continue;
    const locale = botLocale(turn.locale);
    const time = new Intl.DateTimeFormat(locale === 'uk' ? 'uk' : 'en-GB', { hour: '2-digit', minute: '2-digit', timeZone: turn.timezone }).format(turn.resumesAt);
    await enqueue(getDb().db, { connection, chatId: turn.chatId, thread: turn.thread, linkId: turn.linkId, key: `quota:${turn.runId}`, kind: 'note', texts: line(connection.provider, say(locale, 'waitsForClaude', { time })) });
  }
  await Promise.all([...typing.values()].map((turn) => adapterOf(connection.provider).typing(token, turn.chatId, { thread: turn.thread, locale: botLocale(turn.locale) })));
}
