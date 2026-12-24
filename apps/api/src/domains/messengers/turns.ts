/**
 * The assistant's turns seen from the messenger they were asked for in
 * (plan 2026-12-24-006, R11, KTD7): the answer goes back there, "typing"
 * shows meanwhile, and a turn whose person lost access never starts.
 */
import { getDb, schema, eq, and, inArray, isNull, sql } from '@ordi/db';
import { assistantRefusalText } from '@ordi/shared';
import { env } from '../../env';
import type { ChannelAnswer, ChannelHooks, ChannelRefused } from '../assistant/channel-hooks';
import { openChannelConversation } from '../assistant/channel';
import type { DbOrTx } from '../agents/runs';
import type { OutboundText } from './adapter';
import { conversationLink, enqueue, line } from './outbox';
import { adapterOf, linkOfPerson, liveConnection, personWithAccess, tokenOf, wakeMessengers, type ConnectionRow } from './store';
import { botLocale, say } from './words';

const { agentRuns, agentProposals, assistantConversations, messengerLinks, users } = schema;

/** Why this person may no longer ask or be answered there, or null (R14). */
async function accessRefusal(channel: string, ownerId: string, conversationId: string): Promise<string | null> {
  const connection = await liveConnection(channel);
  if (!connection) return 'The messenger is not connected';
  if (!await linkOfPerson(connection, ownerId)) return 'The messenger account was unlinked';
  if (!await personWithAccess(ownerId)) return 'The person may no longer use the assistant';
  return await openChannelConversation(getDb().db, { id: conversationId, ownerId, channel }) ? null : 'The conversation is no longer held in the messenger';
}

/**
 * The answer as messages, written with it. Whether it may still be read is
 * asked when it is sent. An action the turn proposed is approved in ordi for
 * now, so the answer says where; the button beside it is U3.
 */
async function answered(tx: DbOrTx, channel: string, answer: ChannelAnswer): Promise<void> {
  // Stopped by the person: they know.
  if (answer.status === 'cancelled') return;
  const connection = await liveConnection(channel, tx);
  const link = connection && await linkOfPerson(connection, answer.ownerId, tx);
  if (!connection || !link) return;
  const [person] = await tx.select({ locale: users.locale }).from(users).where(eq(users.id, answer.ownerId));
  const locale = botLocale(person?.locale);
  const here = conversationLink(answer.conversationId);
  const [proposed] = await tx.select({ id: agentProposals.id }).from(agentProposals)
    .where(and(eq(agentProposals.runId, answer.run.id), eq(agentProposals.status, 'pending'))).limit(1);
  let texts: OutboundText[] = [];
  if (answer.status === 'sent' && answer.text.trim()) {
    texts = adapterOf(channel).render(proposed ? `${answer.text.trim()}\n\n${say(locale, 'approve', { link: here })}` : answer.text, env.appUrl);
  }
  // Failed, empty, or nothing left of it once drawn: silence would read as still working.
  if (!texts.length) texts = line(channel, say(locale, 'failed', { link: here }));
  await enqueue(tx, { connection, chatId: link.chatId, linkId: link.id, key: `answer:${answer.run.id}`, kind: 'answer', texts, conversationId: answer.conversationId, runId: answer.run.id });
}

/** What waited behind a turn is not done: said once, in the chat it was written in. */
async function refused(tx: DbOrTx, channel: string, { conversationId, ownerId, messageId, refusal }: ChannelRefused): Promise<void> {
  const connection = await liveConnection(channel, tx);
  const link = connection && await linkOfPerson(connection, ownerId, tx);
  const person = link && await personWithAccess(ownerId, tx);
  if (!connection || !link || !person || !await openChannelConversation(tx, { id: conversationId, ownerId, channel })) return;
  const text = say(botLocale(person.locale), 'notStarted', { reason: assistantRefusalText(person.locale, refusal) });
  await enqueue(tx, { connection, chatId: link.chatId, linkId: link.id, key: `refused:${messageId}`, kind: 'note', texts: line(channel, text), conversationId });
}

export const messengerChannelHooks: ChannelHooks = { accessRefusal, answered, refused, wake: wakeMessengers };

/** The turns asked for there that are not over: whose chat waits, and for what. */
async function openTurns(connection: ConnectionRow) {
  return getDb().db.select({
    runId: agentRuns.id, status: agentRuns.status, resumesAt: agentRuns.nextAttemptAt, conversationId: assistantConversations.id,
    chatId: messengerLinks.chatId, linkId: messengerLinks.id, locale: users.locale, timezone: users.timezone,
  }).from(agentRuns)
    .innerJoin(assistantConversations, eq(assistantConversations.id, agentRuns.conversationId))
    .innerJoin(messengerLinks, and(eq(messengerLinks.userId, assistantConversations.ownerId), eq(messengerLinks.provider, connection.provider), eq(messengerLinks.botId, connection.botId)))
    .innerJoin(users, eq(users.id, messengerLinks.userId))
    .where(and(
      eq(assistantConversations.channel, connection.provider), isNull(assistantConversations.channelDetachedAt), eq(users.isActive, true),
      inArray(agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']),
      sql`exists (select 1 from assistant_messages m where m.run_id = ${agentRuns.id} and m.meta ->> 'channel' = ${connection.provider})`,
    )).limit(200);
}

/** Shows "typing" where a turn runs, and says once when it waits for Claude's limit. */
export async function showProgress(connection: ConnectionRow): Promise<void> {
  const turns = await openTurns(connection);
  if (!turns.length) return;
  const token = tokenOf(connection);
  const typing = new Set<string>();
  for (const turn of turns) {
    if (turn.status !== 'waiting_quota') { typing.add(turn.chatId); continue; }
    if (!turn.resumesAt) continue;
    const locale = botLocale(turn.locale);
    const time = new Intl.DateTimeFormat(locale === 'uk' ? 'uk' : 'en-GB', { hour: '2-digit', minute: '2-digit', timeZone: turn.timezone }).format(turn.resumesAt);
    await enqueue(getDb().db, { connection, chatId: turn.chatId, linkId: turn.linkId, key: `quota:${turn.runId}`, kind: 'note', texts: line(connection.provider, say(locale, 'waitsForClaude', { time })) });
  }
  await Promise.all([...typing].map((chatId) => adapterOf(connection.provider).typing(token, chatId)));
}
