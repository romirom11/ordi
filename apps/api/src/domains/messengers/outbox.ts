/**
 * What goes out (plan 2026-12-24-006, KTD7). A message is a row first, written
 * with whatever caused it and once per key, and is claimed before it is sent:
 * two workers never send one message. Whether its person may still read it is
 * asked at that moment, not when it was written (R14).
 *
 * A failure that says nothing was sent is tried again. When nobody knows, a
 * turn's answer is sent once more, since a repeat costs less than silence;
 * anything else is left alone. An approval is sent once more too: it can be
 * decided from either copy, and only once (approvals.ts). A suggestion is
 * not: it is still in the Inbox, and tomorrow's place may bring it again.
 */
import { getDb, schema, eq, and, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { logger } from '../../lib/logger';
import { env } from '../../env';
import { notify } from '../assistant/service';
import type { DbOrTx } from '../agents/runs';
import type { Button, OutboundText } from './adapter';
import { drawFirst } from './approval-message';
import { drawFirstSuggestion, forgetDelivery, noteDelivery, type Delivery } from './suggestion-message';
import { adapterOf, conversationLink, errorKind, liveConnection, personWithAccess, tokenOf, wakeMessengers, type ConnectionRow } from './store';
import { botLocale, say } from './words';

const { messengerMessages, messengerLinks, assistantConversations, users } = schema;
type MessageRow = typeof messengerMessages.$inferSelect;

/** Waits between attempts that certainly sent nothing. */
const RETRY_SECONDS = [2, 5, 15, 60, 300, 900];
/** An answer nobody could deliver for this long is no answer any more. */
const GIVE_UP_MS = { answer: 24 * 3_600_000, approval: 24 * 3_600_000, suggestion: 12 * 3_600_000, note: 3_600_000 };
/** A claim this old lost its process before it could say how the sending went. */
const STALE_CLAIM_SECONDS = 120;
/** How often an answer may be sent when nobody knows whether it arrived. */
const ANSWER_ATTEMPTS = 2;
/** How the key of the notice begins that says where a voice goes: the recording waits for it (inbox.ts). */
export const VOICE_NOTICE = 'voice-told:';
const sentAgain = (kind: string): boolean => kind === 'answer' || kind === 'approval';

export interface Outgoing {
  connection: Pick<ConnectionRow, 'provider' | 'botId'>;
  chatId: string;
  /** The thread of the chat it goes to; none: the chat itself. */
  thread?: string | null;
  /** Null: to an account that is not linked. */
  linkId: string | null;
  key: string;
  kind: 'answer' | 'note';
  texts: OutboundText[];
  conversationId?: string | null;
  runId?: string | null;
  /** The place of the first of them among what the same transaction writes. */
  part?: number;
}

/** Writes the messages, in the caller's transaction. One whose key is there already is not written again. */
export async function enqueue(tx: Pick<DbOrTx, 'insert'>, out: Outgoing): Promise<void> {
  if (!out.texts.length) return;
  await tx.insert(messengerMessages).values(out.texts.map((body, i) => ({
    id: ulid(), provider: out.connection.provider, botId: out.connection.botId, chatId: out.chatId, threadId: out.thread ?? null, linkId: out.linkId,
    key: out.texts.length > 1 ? `${out.key}:${i}` : out.key, kind: out.kind, body, part: (out.part ?? 0) + i,
    conversationId: out.conversationId ?? null, runId: out.runId ?? null,
  }))).onConflictDoNothing({ target: [messengerMessages.provider, messengerMessages.chatId, messengerMessages.key] });
}

/** One of the bot's own lines. */
export const line = (provider: string, text: string): OutboundText[] => adapterOf(provider).render(text, env.appUrl);

/** The next message of each chat, claimed: the ones behind it wait until it is settled, so an answer arrives in order. */
async function claim(connection: ConnectionRow, limit: number): Promise<MessageRow[]> {
  const { db } = getDb();
  // Claimed by a process that is gone: an answer goes once more, the rest is settled as unknown.
  await db.execute(sql`
    update messenger_messages set
      status = case when kind in ('answer', 'approval') and attempts < ${ANSWER_ATTEMPTS} then 'pending' else 'unknown' end,
      body = case when kind = 'answer' and attempts < ${ANSWER_ATTEMPTS} then body end,
      last_error = 'The worker stopped while sending it'
    where provider = ${connection.provider} and status = 'sending' and updated_at < now() - make_interval(secs => ${STALE_CLAIM_SECONDS})`);
  const claimed = await db.execute(sql`
    with due as (
      select m.id from messenger_messages m
      where m.provider = ${connection.provider} and m.status = 'pending' and m.next_attempt_at <= now()
        and not exists (
          select 1 from messenger_messages e
          where e.provider = m.provider and e.chat_id = m.chat_id and e.status in ('pending', 'sending')
            and (e.created_at, e.part, e.id) < (m.created_at, m.part, m.id))
      order by m.created_at, m.part
      for update of m skip locked
      limit ${limit}
    )
    update messenger_messages as message set status = 'sending', attempts = message.attempts + 1
    from due where message.id = due.id and message.status = 'pending'
    returning message.id`) as unknown as { id: string }[];
  const rows: MessageRow[] = [];
  for (const { id } of claimed) {
    const [row] = await db.select().from(messengerMessages).where(eq(messengerMessages.id, id));
    if (row) rows.push(row);
  }
  return rows;
}

/** Why this message may not go to its chat now, or null. A message that is gone went with its link. */
export async function heldBack(connection: ConnectionRow, message: MessageRow): Promise<string | null> {
  if (message.botId !== connection.botId) return 'The bot was replaced';
  if (!message.linkId) return null;
  const { db } = getDb();
  const [link] = await db.select().from(messengerLinks).where(eq(messengerLinks.id, message.linkId));
  if (!link || link.chatId !== message.chatId) return 'The account was unlinked';
  if (!await personWithAccess(link.userId)) return 'The person may no longer use the assistant';
  if (message.conversationId) {
    const [conv] = await db.select({ detachedAt: assistantConversations.channelDetachedAt }).from(assistantConversations).where(eq(assistantConversations.id, message.conversationId));
    if (!conv || conv.detachedAt) return DETACHED;
  }
  return null;
}
export const DETACHED = 'The conversation is no longer held there';

async function settle(id: string, set: Partial<typeof messengerMessages.$inferInsert>): Promise<void> {
  await getDb().db.update(messengerMessages).set(set).where(and(eq(messengerMessages.id, id), eq(messengerMessages.status, 'sending')));
}

/** An answer that may hold what may no longer be shown: the person hears where it is instead. */
async function tellDetached(connection: ConnectionRow, message: MessageRow): Promise<void> {
  if (message.kind !== 'answer' || !message.linkId || !message.conversationId) return;
  const { db } = getDb();
  const [person] = await db.select({ locale: users.locale }).from(messengerLinks).innerJoin(users, eq(users.id, messengerLinks.userId)).where(eq(messengerLinks.id, message.linkId));
  if (!person) return;
  await enqueue(db, {
    connection, chatId: message.chatId, thread: message.threadId, linkId: message.linkId, key: `detached:${message.runId}`, kind: 'note',
    texts: line(connection.provider, say(botLocale(person.locale), 'detached', { link: conversationLink(message.conversationId) })),
  });
}

async function sendOne(connection: ConnectionRow, message: MessageRow): Promise<void> {
  const why = await heldBack(connection, message);
  // An approval is written as it is sent: about the records as they are then, with ids for its buttons that are nowhere else.
  const drawn: { text: OutboundText; buttons?: Button[][]; then?: Partial<MessageRow>; delivery?: Delivery } | null = why ? null
    : message.kind === 'approval' ? await drawFirst(message) : message.kind === 'suggestion' ? await drawFirstSuggestion(message) : message.body ? { text: message.body as OutboundText } : null;
  if (!drawn) {
    await settle(message.id, { status: 'dropped', body: null, lastError: why ?? 'Nothing to send' });
    if (why === DETACHED) await tellDetached(connection, message);
    return;
  }
  if (drawn.delivery && !await noteDelivery(drawn.delivery)) {
    await settle(message.id, { status: 'dropped', body: null, lastError: 'It came to them today already' });
    return;
  }
  const result = await adapterOf(connection.provider).send(tokenOf(connection), message.chatId, drawn.text, drawn.buttons, message.threadId);
  if (result.ok) {
    await settle(message.id, { status: 'sent', body: null, lastError: null, sentAt: new Date(), externalMessageId: result.messageId, ...drawn.then });
    if (message.kind === 'answer') await readThere(message);
    return;
  }
  if (drawn.delivery && result.kind !== 'unknown') await forgetDelivery(drawn.delivery);
  if (result.kind === 'refused') {
    await settle(message.id, { status: 'failed', body: null, lastError: result.error });
    return;
  }
  const tooOld = Date.now() - message.createdAt.getTime() > GIVE_UP_MS[message.kind as keyof typeof GIVE_UP_MS];
  const again = result.kind === 'retry' ? !tooOld : sentAgain(message.kind) && message.attempts < ANSWER_ATTEMPTS;
  if (!again) {
    await settle(message.id, { status: result.kind === 'retry' ? 'failed' : 'unknown', body: null, lastError: result.error });
    return;
  }
  const wait = (result.kind === 'retry' ? result.afterSeconds : null) ?? RETRY_SECONDS[Math.min(message.attempts - 1, RETRY_SECONDS.length - 1)]!;
  await settle(message.id, { status: 'pending', lastError: result.error, nextAttemptAt: new Date(Date.now() + wait * 1000) });
}

/** The person has the answer in the messenger: it is no news in the app. */
async function readThere(message: MessageRow): Promise<void> {
  if (!message.conversationId || !message.runId) return;
  const { db } = getDb();
  const [conv] = await db.update(assistantConversations).set({
    readAt: sql`greatest(${assistantConversations.readAt}, (select a.created_at from assistant_messages a where a.run_id = ${message.runId} and a.role = 'assistant' limit 1))`,
  }).where(eq(assistantConversations.id, message.conversationId)).returning({ ownerId: assistantConversations.ownerId });
  if (conv) notify(conv.ownerId, message.conversationId, { stateOnly: true });
}

/** Sends what is due, until nothing is. Answers how many were tried. */
export async function deliverMessages(provider: string): Promise<number> {
  let tried = 0;
  for (;;) {
    const connection = await liveConnection(provider);
    if (!connection) return tried;
    const batch = await claim(connection, 10);
    if (!batch.length) return tried;
    tried += batch.length;
    // Different chats, by the claim: they do not wait for each other.
    await Promise.all(batch.map((m) => sendOne(connection, m).catch((e: unknown) => {
      // It stays claimed, and is recovered as one whose process is gone.
      logger.error({ ...errorKind(e), messageId: m.id }, 'messenger message not sent');
    })));
    if (batch.some((m) => m.key.startsWith(VOICE_NOTICE))) wakeMessengers();
  }
}
