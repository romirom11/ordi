/**
 * Whose account is whose (plan 2026-12-24-006, KD5): a person takes a
 * one-time code in their profile and gives it to the bot from the account to
 * link. One account is one person's, and a person has one per messenger.
 */
import { randomInt } from 'node:crypto';
import { getDb, schema, eq, and, gt, isNull, inArray, ne, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  AGENT_RUN_ACTIVE_STATUSES, MESSENGER_CODE_LENGTH, MESSENGER_CODE_MINUTES, MESSENGER_PROVIDERS, type MessengerLinkCodeView, type MessengerProvider, type MyMessengerView,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { sha256 } from '../../lib/crypto';
import { writeActivity } from '../../core/activity';
import { broadcaster } from '../../core/events';
import type { DbOrTx } from '../agents/runs';
import { detachChannel, turnChannel } from '../assistant/channel';
import { notify, stopTurn } from '../assistant/service';
import { loadSettings } from '../assistant/settings';
import type { ExternalUser } from './adapter';
import { adapterOf, linkOfPerson, liveConnection, personWithAccess, wakeMessengers, type ConnectionRow, type LinkRow } from './store';
import { enqueue, line } from './outbox';
import { botLocale, say } from './words';

const { messengerLinks, messengerLinkCodes, notifications, agentRuns } = schema;

/** No 0 and O, 1, I and L: it may be typed from a screen. 31 letters, ten of them: 49 bits, for ten minutes and five tries. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** The code as it is compared: however it was typed. Null when it cannot be one. */
export function readCode(text: string): string | null {
  const code = text.toUpperCase().replace(/[\s-]+/g, '');
  return code.length === MESSENGER_CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

function botView(connection: ConnectionRow): MyMessengerView['bot'] {
  return { name: connection.botName, username: connection.botUsername, url: adapterOf(connection.provider).openUrl({ id: connection.botId, username: connection.botUsername }) };
}

/** The messengers a person can use, and the account they linked in each. */
export async function myMessengers(actor: Actor): Promise<MyMessengerView[]> {
  const { messengerAmounts } = await loadSettings();
  const views = await Promise.all(MESSENGER_PROVIDERS.map(async (provider): Promise<MyMessengerView[]> => {
    const connection = await liveConnection(provider);
    if (!connection) return [];
    const link = await linkOfPerson(connection, actor.userId);
    return [{
      provider, bot: botView(connection),
      link: link ? { name: link.name, username: link.username, linkedAt: link.createdAt.toISOString(), suggestions: link.suggestions } : null,
      amounts: messengerAmounts,
    }];
  }));
  return views.flat();
}

/**
 * Whether ordi's suggestions go to this account too. They go to one messenger
 * at a time, or the day would ring twice: switched on in one, they are off in
 * the others. Answers where they went before.
 */
export async function wantSuggestions(tx: Pick<DbOrTx, 'select' | 'update'>, link: Pick<LinkRow, 'id' | 'userId'>, on: boolean): Promise<MessengerProvider[]> {
  if (!on) {
    await tx.update(messengerLinks).set({ suggestions: false }).where(eq(messengerLinks.id, link.id));
    return [];
  }
  const before = await tx.select({ provider: messengerLinks.provider }).from(messengerLinks)
    .where(and(eq(messengerLinks.userId, link.userId), ne(messengerLinks.id, link.id), eq(messengerLinks.suggestions, true)));
  // One statement: of two switched on at once, one stays on.
  await tx.update(messengerLinks).set({ suggestions: sql`${messengerLinks.id} = ${link.id}` }).where(eq(messengerLinks.userId, link.userId));
  return before.map((b) => b.provider as MessengerProvider);
}

/** The same, asked for in the profile or by an agent. The worker sends today's at its next look, and no older ones. */
export async function setSuggestions(actor: Actor, provider: MessengerProvider, on: boolean): Promise<MyMessengerView[]> {
  const connection = await liveConnection(provider);
  const link = connection && await linkOfPerson(connection, actor.userId);
  if (!link) throw err.notFound('No account is linked');
  await wantSuggestions(getDb().db, link, on);
  return myMessengers(actor);
}

/** A new code; the one before it stops working. */
export async function createLinkCode(actor: Actor, provider: MessengerProvider): Promise<MessengerLinkCodeView> {
  const connection = await liveConnection(provider);
  if (!connection) throw err.domain('No bot is connected for this messenger');
  if (await linkOfPerson(connection, actor.userId)) throw err.domain('An account is already linked. Unlink it first.');
  const code = Array.from({ length: MESSENGER_CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const expiresAt = new Date(Date.now() + MESSENGER_CODE_MINUTES * 60_000);
  await getDb().db.transaction(async (tx) => {
    await tx.delete(messengerLinkCodes).where(and(eq(messengerLinkCodes.provider, provider), eq(messengerLinkCodes.userId, actor.userId)));
    await tx.insert(messengerLinkCodes).values({ id: ulid(), provider, userId: actor.userId, codeHash: sha256(code), expiresAt });
  });
  return { code, url: adapterOf(provider).openUrl({ id: connection.botId, username: connection.botUsername }, code), expiresAt: expiresAt.toISOString() };
}

/** Whose unused, unexpired code this is, without using it. */
export async function codeOwner(reader: Pick<DbOrTx, 'select'>, provider: string, code: string): Promise<string | null> {
  const [row] = await reader.select({ userId: messengerLinkCodes.userId }).from(messengerLinkCodes).where(and(
    eq(messengerLinkCodes.provider, provider), eq(messengerLinkCodes.codeHash, sha256(code)), isNull(messengerLinkCodes.usedAt), gt(messengerLinkCodes.expiresAt, sql`now()`),
  ));
  return row?.userId ?? null;
}

/**
 * Links the account to the code's person, in the caller's transaction. Null
 * for any reason it cannot be: the caller tells them all the same.
 */
export async function redeemCode(tx: DbOrTx, connection: ConnectionRow, code: string, user: ExternalUser, chatId: string): Promise<{ link: LinkRow; locale: string; name: string } | null> {
  // The update is the check: of two uses at once, one finds it unused.
  const [used] = await tx.update(messengerLinkCodes).set({ usedAt: sql`now()` }).where(and(
    eq(messengerLinkCodes.provider, connection.provider), eq(messengerLinkCodes.codeHash, sha256(code)), isNull(messengerLinkCodes.usedAt), gt(messengerLinkCodes.expiresAt, sql`now()`),
  )).returning({ userId: messengerLinkCodes.userId });
  if (!used) return null;
  const person = await personWithAccess(used.userId, tx);
  if (!person) return null;
  const [link] = await tx.insert(messengerLinks).values({
    id: ulid(), provider: connection.provider, botId: connection.botId, userId: person.userId,
    externalUserId: user.id, chatId, name: user.name.slice(0, 200), username: user.username,
  }).onConflictDoNothing().returning();
  if (!link) return null;
  await writeActivity(tx, {
    entityType: 'messenger_link', entityId: person.userId, action: 'linked', actorId: person.userId, actorType: 'user',
    after: { provider: link.provider, account: link.username ? `@${link.username}` : link.name },
  });
  await tx.insert(notifications).values({
    id: ulid(), userId: person.userId, type: 'messenger.linked',
    payload: { provider: link.provider, name: link.name, username: link.username },
  });
  return { link, locale: person.locale, name: person.name };
}

/** Tells the person's open pages that an account was linked: their profile, the bell and the Inbox. */
export function announceLinked(userId: string): void {
  broadcaster.broadcast({ event: 'notification.created', data: { type: 'messenger.linked' }, userScope: [userId] });
}

/** Cancels the turns asked for in the messenger, running ones too: their answers have nowhere to go. */
async function stopChannelTurns(userId: string, conversationIds: string[]): Promise<void> {
  if (!conversationIds.length) return;
  const active = await getDb().db.select({ id: agentRuns.id, conversationId: agentRuns.conversationId }).from(agentRuns)
    .where(and(inArray(agentRuns.conversationId, conversationIds), inArray(agentRuns.status, [...AGENT_RUN_ACTIVE_STATUSES])));
  for (const run of active) if (await turnChannel(run.id)) await stopTurn({ userId }, run.conversationId!);
}

/**
 * Unlinks the person's account (R14): nothing more is read from it or sent
 * to it, and what it had asked for is stopped. Its conversations stay in the app.
 */
export async function unlinkMine(actor: Actor, provider: MessengerProvider): Promise<void> {
  const connection = await liveConnection(provider);
  const { db } = getDb();
  const conversations = await db.transaction(async (tx) => {
    // What was still to be sent to it goes with it (messenger_messages.link_id).
    const [link] = await tx.delete(messengerLinks).where(and(eq(messengerLinks.provider, provider), eq(messengerLinks.userId, actor.userId))).returning();
    if (!link) throw err.notFound('No account is linked');
    const detached = await detachChannel(tx, { channel: provider, ownerId: actor.userId });
    await writeActivity(tx, {
      entityType: 'messenger_link', entityId: actor.userId, action: 'unlinked', actorId: actor.userId, actorType: actor.actorType,
      before: { provider, account: link.username ? `@${link.username}` : link.name },
    });
    if (connection && connection.botId === link.botId) {
      await enqueue(tx, { connection, chatId: link.chatId, linkId: null, key: `unlinked:${link.id}`, kind: 'note', texts: line(provider, say(botLocale(actor.locale), 'unlinked')) });
    }
    return detached;
  });
  await stopChannelTurns(actor.userId, conversations);
  for (const id of conversations) notify(actor.userId, id);
  wakeMessengers();
}
