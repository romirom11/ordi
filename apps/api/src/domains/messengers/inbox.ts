/**
 * What comes in (plan 2026-12-24-006, R12-R16). An update is stored before the
 * messenger is told it arrived, and handled once: in one transaction its
 * message joins the conversation, the reply is written and the update is
 * marked, its text erased. A process that dies before that leaves it for the
 * next one; one that dies after it leaves at most a turn to queue, which the
 * worker finds (strandedChannelConversations).
 *
 * A chat is handled by one worker at a time and in order. Messages sent one
 * after another within a moment make one turn. A voice message holds the chat
 * until it was listened to, which happens elsewhere (voices.ts). Presses of buttons wait for
 * none of that and are handled apart (approvals.ts).
 */
import { getDb, schema, eq, and, asc, isNull, inArray, notInArray, gt, like, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { assistantRefusalText } from '@ordi/shared';
import { logger } from '../../lib/logger';
import type { DbOrTx } from '../agents/runs';
import { channelConversationAbout, openChannelConversation, storeChannelMessages, type ChannelMessage } from '../assistant/channel';
import { notify, queueNextTurn, stopTurn } from '../assistant/service';
import { turnRefusal } from '../assistant/settings';
import { voiceDestination } from '../assistant/voice-settings';
import { markSeen } from '../suggestions/service';
import type { Inbound, InboundMessage, OutboundText } from './adapter';
import { announceLinked, codeOwner, readCode, redeemCode } from './links';
import { enqueue, line, VOICE_NOTICE } from './outbox';
import { suggestionsOnText } from './suggestions';
import { adapterOf, errorKind, liveConnection, personWithAccess, wakeMessengers, type ConnectionRow, type LinkRow, type LinkedPerson } from './store';
import { claimHearing, heardBack, keepRoom, leaveRoom, MOST_TRIES, startHearing, stopHearing, unheardOf, whyNot, wordsOf, type Hearing } from './voices';
import { botLocale, say, type BotLocale, type BotWord } from './words';

const { messengerConnections, messengerUpdates, messengerLinks, messengerMessages, assistantMessages, agentRuns } = schema;
type UpdateRow = typeof messengerUpdates.$inferSelect;
/** `beingHeard`: somebody listens to it now. */
type WaitingRow = UpdateRow & { beingHeard: boolean };

/** How long after the last message a turn starts, and how long a chat that keeps writing is waited for. */
export const timing = { joinMs: 1_500, joinAtMostMs: 10_000 };
/** A conversation this long silent is over: the next message opens another (R12). */
const SILENCE_MS = 12 * 3_600_000;
/** Messages an account may send (R16). */
export const RATE = { messages: 40, minutes: 10 };
/** Codes an account that is not linked may try in an hour. */
const CODE_TRIES = 5;
/** An update that keeps failing is given up, so the chat behind it goes on. */
const MAX_ATTEMPTS = 5;

/** Stores the messages, each once whatever is delivered twice. */
export async function storeUpdates(tx: Pick<DbOrTx, 'insert'>, connection: Pick<ConnectionRow, 'provider' | 'botId'>, messages: Inbound[], late = false): Promise<void> {
  if (!messages.length) return;
  await tx.insert(messengerUpdates).values(messages.map((m) => ({
    id: ulid(), provider: connection.provider, botId: connection.botId, updateId: m.updateId, externalUserId: m.user.id, chatId: m.chatId, body: late && m.kind === 'press' ? { ...m, late } : m,
  }))).onConflictDoNothing({ target: [messengerUpdates.provider, messengerUpdates.botId, messengerUpdates.updateId] });
}

/** An update that is a press of a button. */
export const IS_PRESS = sql`${messengerUpdates.body} ->> 'kind' = 'press'`;
/** A press that may have waited longer than this starts nothing: the person may have moved on, or lost and got back their access. */
export const LATE_MS = 5 * 60_000;

/**
 * When ordi last had everything the messenger had for it. An update that
 * comes now was made after this, and nothing says how long after: the
 * messenger does not tell when a button was pressed.
 */
export const caughtUpAt = (connection: Pick<ConnectionRow, 'lastSeenAt' | 'connectedAt'>): Date => connection.lastSeenAt ?? connection.connectedAt;

/** A webhook with nothing waiting at the messenger: we have it all, unless a press that did wait is still to be looked at. */
export async function webhookCaughtUp(connection: ConnectionRow, at: Date): Promise<void> {
  const { db } = getDb();
  const [open] = await db.select({ id: messengerUpdates.id }).from(messengerUpdates)
    .where(and(eq(messengerUpdates.provider, connection.provider), eq(messengerUpdates.botId, connection.botId), isNull(messengerUpdates.handledAt), IS_PRESS)).limit(1);
  if (open) return;
  await db.update(messengerConnections).set({ lastSeenAt: at })
    .where(and(eq(messengerConnections.id, connection.id), eq(messengerConnections.botId, connection.botId), eq(messengerConnections.mode, 'webhook')));
}

const IS_MESSAGE = sql`${messengerUpdates.body} ->> 'kind' is distinct from 'press'`;

const COMMAND = /^\/(start|new|stop|help|suggestions_on|suggestions_off)(?:@\w+)?(?:\s+([\s\S]*))?$/i;
/** A command the person typed: a forwarded one is somebody else's text. */
function commandOf(m: InboundMessage): { name: string; rest: string } | null {
  const match = m.kind === 'text' && !m.forwardedFrom ? COMMAND.exec(m.text.trim()) : null;
  return match ? { name: match[1]!.toLowerCase(), rest: match[2]?.trim() ?? '' } : null;
}

/** What to do once the transaction has committed. */
interface After {
  turns: Array<{ userId: string; conversationId: string }>;
  linked: string[];
  /** Suggestions the person asks about: they have seen those. */
  seen: Array<{ userId: string; id: string }>;
  rest: boolean;
  /** A voice message has to be listened to before anything goes on: by this process, or it is already. */
  held: boolean;
  /** A place was kept to listen to it here. */
  room: boolean;
  hear: Hearing | null;
  /** Voice messages that /stop took back: nobody listens to them any longer. */
  stopped: string[];
}

class Chat {
  private written = 0;
  private replies = new Map<string, number>();
  constructor(
    readonly tx: DbOrTx, readonly connection: ConnectionRow, readonly chatId: string, readonly after: After,
  ) {}

  /**
   * One of the bot's own lines, once per update: keyed by the update and which
   * of its lines this is. An update that waits is looked at again beside others
   * than before, so what else a pass writes must not be in the key.
   */
  async reply(update: Pick<UpdateRow, 'updateId'>, linkId: string | null, text: string | OutboundText[], key?: string): Promise<void> {
    const texts = typeof text === 'string' ? line(this.connection.provider, text) : text;
    const nth = this.replies.get(update.updateId) ?? 0;
    if (!key) this.replies.set(update.updateId, nth + 1);
    await enqueue(this.tx, { connection: this.connection, chatId: this.chatId, linkId, key: key ?? `reply:${update.updateId}:${nth}`, kind: 'note', texts, part: this.written });
    this.written += texts.length;
  }

  async done(updates: UpdateRow[], outcome: string): Promise<void> {
    if (!updates.length) return;
    await this.tx.update(messengerUpdates).set({ handledAt: sql`now()`, outcome, body: null }).where(inArray(messengerUpdates.id, updates.map((u) => u.id)));
  }
}

const bodyOf = (u: UpdateRow): InboundMessage => u.body as InboundMessage;

/** How many the account sent within the last `minutes`, up to this one: what is behind it has not had its turn. */
export async function countUpdates(tx: DbOrTx, update: UpdateRow, minutes: number, outcome?: string): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(messengerUpdates).where(and(
    eq(messengerUpdates.provider, update.provider), eq(messengerUpdates.externalUserId, update.externalUserId),
    gt(messengerUpdates.receivedAt, sql`now() - make_interval(mins => ${minutes})`),
    sql`${messengerUpdates.updateId}::numeric <= ${update.updateId}::numeric`, ...(outcome ? [eq(messengerUpdates.outcome, outcome)] : []),
  ));
  return Number(row?.n ?? 0);
}

/** Whether a line of this kind went to the chat within the last `minutes`. */
async function saidLately(chat: Chat, prefix: string, minutes: number): Promise<boolean> {
  const [row] = await chat.tx.select({ id: messengerMessages.id }).from(messengerMessages).where(and(
    eq(messengerMessages.provider, chat.connection.provider), eq(messengerMessages.chatId, chat.chatId), like(messengerMessages.key, `${prefix}:%`),
    gt(messengerMessages.createdAt, sql`now() - make_interval(mins => ${minutes})`),
  )).limit(1);
  return !!row;
}

/**
 * An account that is not linked, or whose person may no longer use the
 * assistant (R16, KD10): a code may link it, and everything else gets the one
 * line, at most once an hour. Nothing says why, or whose bot this is.
 */
async function stranger(chat: Chat, updates: UpdateRow[], linked: boolean): Promise<void> {
  for (const update of updates) {
    const m = bodyOf(update);
    const command = commandOf(m);
    const code = linked || m.forwardedFrom || m.kind !== 'text' ? null : readCode(command?.name === 'start' ? command.rest : m.text);
    if (code) {
      // Counted before it is looked at: past the limit a right code is a wrong one.
      const tried = await countUpdates(chat.tx, update, 60, 'bad_code');
      const done = tried < CODE_TRIES ? await redeem(chat, code, m) : null;
      if (done) {
        await chat.done([update], 'linked');
        await chat.reply(update, done.link.id, say(botLocale(done.locale), 'linked', { name: done.name }));
        chat.after.linked.push(done.link.userId);
        // What came after the code is the person's: the next look finds them linked.
        return;
      }
    }
    if (!await saidLately(chat, 'stranger', 60)) {
      await chat.reply(update, null, say(botLocale(m.user.language), 'stranger'), `stranger:${update.updateId}`);
    }
    await chat.done([update], code ? 'bad_code' : 'stranger');
  }
}

/** In a savepoint: a code that cannot be used is not used up. */
async function redeem(chat: Chat, code: string, m: InboundMessage): Promise<Awaited<ReturnType<typeof redeemCode>>> {
  const refused = Symbol('refused');
  try {
    return await chat.tx.transaction(async (sp) => {
      const done = await redeemCode(sp, chat.connection, code, m.user, m.chatId);
      if (!done) throw refused;
      return done;
    });
  } catch (e) {
    if (e === refused) return null;
    throw e;
  }
}

/** The conversation of the bot's message this one replies to, if it may go on there. */
async function repliedConversation(chat: Chat, link: LinkRow, m: InboundMessage): Promise<string | null> {
  if (!m.replyTo) return null;
  const [sent] = await chat.tx.select({ conversationId: messengerMessages.conversationId }).from(messengerMessages)
    .where(and(eq(messengerMessages.linkId, link.id), eq(messengerMessages.externalMessageId, m.replyTo))).limit(1);
  if (!sent?.conversationId) return null;
  return (await openChannelConversation(chat.tx, { id: sent.conversationId, ownerId: link.userId, channel: link.provider }))?.id ?? null;
}

/**
 * The suggestion whose message this one replies to: what "Discuss" is about in
 * the app. Its id only: the title was written under the settings and the access
 * of that moment, and the assistant reads it under today's.
 */
async function repliedSuggestion(chat: Chat, link: LinkRow, m: InboundMessage): Promise<ChannelMessage['about']> {
  if (!m.replyTo) return null;
  const [sent] = await chat.tx.select({ id: messengerMessages.suggestionId }).from(messengerMessages)
    .where(and(eq(messengerMessages.linkId, link.id), eq(messengerMessages.externalMessageId, m.replyTo))).limit(1);
  return sent?.id ? { entityType: 'suggestion', entityId: sent.id } : null;
}

/** Where a message with no reply goes: the conversation at hand, unless it has been silent for long. */
async function currentConversation(chat: Chat, link: LinkRow): Promise<string | null> {
  if (!link.conversationId) return null;
  const conv = await openChannelConversation(chat.tx, { id: link.conversationId, ownerId: link.userId, channel: link.provider });
  return conv && Date.now() - conv.lastMessageAt.getTime() < SILENCE_MS ? conv.id : null;
}

/**
 * Whether the person was told where this recording would go. Writes the notice
 * when there is none yet; `waits` until the messenger took it, and `never`
 * when it did not and will not, or nobody knows.
 */
async function toldWhere(chat: Chat, link: LinkRow, locale: BotLocale, update: UpdateRow, to: { id: string; name: string }): Promise<'told' | 'waits' | 'never'> {
  if (link.voiceTold === to.id) return 'told';
  const key = `${VOICE_NOTICE}${to.id}:${update.updateId}`;
  const [notice] = await chat.tx.select({ status: messengerMessages.status }).from(messengerMessages)
    .where(and(eq(messengerMessages.provider, link.provider), eq(messengerMessages.chatId, chat.chatId), eq(messengerMessages.key, key)));
  if (!notice) {
    // A name is no markup: composed, not rendered.
    await chat.reply(update, link.id, [adapterOf(link.provider).compose([[{ text: say(locale, 'voiceTold', { name: to.name }) }]])], key);
    return 'waits';
  }
  if (notice.status === 'pending' || notice.status === 'sending') return 'waits';
  if (notice.status !== 'sent') return 'never';
  await chat.tx.update(messengerLinks).set({ voiceTold: to.id }).where(eq(messengerLinks.id, link.id));
  return 'told';
}

/**
 * A voice message nobody has listened to yet: claims it for this process, or
 * says why it is not listened to. True: the chat waits for its words.
 */
async function listen(chat: Chat, link: LinkRow, who: LinkedPerson, update: WaitingRow): Promise<boolean> {
  if (update.beingHeard) return true;
  const { tx } = chat;
  const { recording } = bodyOf(update);
  const locale = botLocale(who.locale);
  // Asked before anything is fetched or paid for.
  const refusal = await turnRefusal(link.userId, tx);
  const to = refusal ? null : await voiceDestination(tx);
  const unheard = unheardOf(recording);
  let why = refusal ? assistantRefusalText(who.locale, refusal) : !to ? whyNot(who, 'voice_off') : unheard ? whyNot(who, unheard)
    : update.attempts >= MOST_TRIES ? say(locale, 'broken') : null;
  if (!why && to) {
    chat.after.room = keepRoom();
    if (!chat.after.room) return true;
    const told = await toldWhere(chat, link, locale, update, to);
    if (told === 'waits') return true;
    if (told === 'never') why = say(locale, 'broken');
  }
  if (why || !to) {
    await chat.reply(update, link.id, why!);
    await chat.done([update], refusal ? 'refused' : 'unread');
    return false;
  }
  chat.after.hear = { connection: chat.connection, updateId: update.id, claim: await claimHearing(tx, update.id), linkId: link.id, chatId: chat.chatId, userId: link.userId, recording: recording!, destination: to.id };
  return true;
}

/** A person's messages, in order: commands at once, words gathered into one turn per conversation. */
async function person(chat: Chat, link: LinkRow, who: LinkedPerson, updates: WaitingRow[]): Promise<void> {
  const { tx, after } = chat;
  const locale: BotLocale = botLocale(who.locale);
  const tell = (update: UpdateRow, word: BotWord) => chat.reply(update, link.id, say(locale, word));
  let current = await currentConversation(chat, link);
  let gathered: { updates: UpdateRow[]; messages: ChannelMessage[] } = { updates: [], messages: [] };

  const move = async (to: string | null) => {
    current = to;
    await tx.update(messengerLinks).set({ conversationId: to }).where(eq(messengerLinks.id, link.id));
  };
  const flush = async () => {
    const { updates: from, messages } = gathered;
    gathered = { updates: [], messages: [] };
    if (!messages.length) return;
    const refusal = await turnRefusal(link.userId, tx);
    if (refusal) {
      await chat.reply(from.at(-1)!, link.id, assistantRefusalText(who.locale, refusal));
      await chat.done(from, 'refused');
      return;
    }
    const id = await storeChannelMessages(tx, { ownerId: link.userId, channel: link.provider, conversationId: current, messages });
    if (id !== current) await move(id);
    after.turns.push({ userId: link.userId, conversationId: id });
    await chat.done(from, 'turn');
  };

  /** A voice message nobody listened to was in what the next /stop stops. */
  let unheard = false;
  const stopFollows = (i: number) => updates.slice(i + 1).map((u) => commandOf(bodyOf(u))).find(Boolean)?.name === 'stop';

  for (const [i, update] of updates.entries()) {
    const m = bodyOf(update);
    if (await countUpdates(tx, update, RATE.minutes) > RATE.messages) {
      if (!await saidLately(chat, 'limited', RATE.minutes)) await chat.reply(update, link.id, say(locale, 'tooMany'), `limited:${update.updateId}`);
      await chat.done([update], 'limited');
      continue;
    }
    const command = commandOf(m);
    if (command) {
      if (command.name === 'stop') {
        // It stops what is committed: what this pass has stored is not yet, so the next one starts here.
        if (after.turns.some((t) => t.conversationId === current)) {
          after.rest = true;
          return;
        }
        // What was gathered is part of what is stopped.
        await chat.done(gathered.updates, 'stopped');
        const waited = gathered.messages.length > 0 || unheard;
        unheard = false;
        gathered = { updates: [], messages: [] };
        const running = !!current && await isBusy(current);
        // Not in this transaction, and harmless twice: a repeat finds nothing to stop.
        if (running) await stopTurn({ userId: link.userId }, current!);
        await tell(update, waited || running ? 'stopped' : 'nothingToStop');
      } else if (command.name === 'new') {
        await flush();
        await move(null);
        if (command.rest) {
          gathered = { updates: [update], messages: [{ text: command.rest, quote: null }] };
          continue;
        }
        await tell(update, 'fresh');
      } else if (command.name === 'suggestions_on' || command.name === 'suggestions_off') {
        link.suggestions = command.name === 'suggestions_on';
        await tx.update(messengerLinks).set({ suggestions: link.suggestions }).where(eq(messengerLinks.id, link.id));
        await chat.reply(update, link.id, link.suggestions ? await suggestionsOnText(link.userId, locale) : say(locale, 'suggestionsOff'));
      } else if (command.name === 'start' && command.rest) {
        const code = readCode(command.rest);
        const owner = code ? await codeOwner(tx, link.provider, code) : null;
        await tell(update, owner && owner !== link.userId ? 'otherAccount' : 'alreadyLinked');
      } else {
        const voice = await voiceDestination(tx) ? `\n\n${say(locale, 'helpVoice')}` : '';
        await chat.reply(update, link.id, `${say(locale, 'help')}\n${say(locale, link.suggestions ? 'helpSuggestionsOn' : 'helpSuggestionsOff')}${voice}`);
      }
      await chat.done([update], 'command');
      continue;
    }
    if (m.kind === 'voice' && !m.heard) {
      if (stopFollows(i)) {
        unheard = true;
        after.stopped.push(update.id);
        await chat.done([update], 'stopped');
        continue;
      }
      if (!await listen(chat, link, who, update)) continue;
      // What was gathered before it waits too: said within a moment, it is one turn with it.
      after.held = true;
      return;
    }
    if (m.heard) {
      if ('failed' in m.heard || !m.heard.text) {
        await chat.reply(update, link.id, 'failed' in m.heard ? whyNot(who, m.heard.failed) : say(locale, 'voiceNothing'));
        await chat.done([update], 'unread');
        continue;
      }
      await chat.reply(update, link.id, heardBack(link.provider, locale, m.heard.text));
    } else if (m.kind !== 'text' || !m.text.trim()) {
      await tell(update, 'noFiles');
      await chat.done([update], 'unread');
      continue;
    }
    const about = await repliedSuggestion(chat, link, m);
    const replied = about ? await channelConversationAbout(tx, { ownerId: link.userId, channel: link.provider, entityId: about.entityId }) : await repliedConversation(chat, link, m);
    // About a suggestion for the first time: a conversation of its own, as "Discuss" opens one in the app.
    if (about ? replied !== current || !replied : replied && replied !== current) {
      await flush();
      await move(replied);
    }
    if (about) after.seen.push({ userId: link.userId, id: about.entityId });
    gathered.updates.push(update);
    gathered.messages.push({ ...wordsOf(m), about });
  }
  await flush();
}

/** A turn is running or waiting in the conversation, or a message waits for one. */
async function isBusy(conversationId: string): Promise<boolean> {
  const { db } = getDb();
  const [run] = await db.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(eq(agentRuns.conversationId, conversationId), inArray(agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']))).limit(1);
  if (run) return true;
  const [message] = await db.select({ id: assistantMessages.id }).from(assistantMessages)
    .where(and(eq(assistantMessages.conversationId, conversationId), eq(assistantMessages.status, 'queued'))).limit(1);
  return !!message;
}

/**
 * Handles what waits in one chat. Answers in how many milliseconds to look at
 * it again: null when nothing is left, or another worker has it.
 */
export async function handleChat(provider: string, chatId: string): Promise<number | null> {
  const { db } = getDb();
  const after: After = { turns: [], linked: [], seen: [], rest: false, held: false, room: false, hear: null, stopped: [] };
  let again: number | null = null;
  let handled = false;
  try {
    await db.transaction(async (tx) => {
      const [lock] = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${`messenger:${provider}:${chatId}`}, 0)) as mine`) as unknown as { mine: boolean }[];
      if (!lock?.mine) { again = 1_000; return; }
      const connection = await liveConnection(provider, tx);
      if (!connection) return;
      const rows = await tx.select({ update: messengerUpdates, ageMs: sql<number>`(extract(epoch from clock_timestamp() - ${messengerUpdates.receivedAt}) * 1000)::float8`, beingHeard: sql<boolean>`coalesce(${messengerUpdates.hearingUntil} > clock_timestamp(), false)` })
        .from(messengerUpdates)
        .where(and(eq(messengerUpdates.provider, provider), eq(messengerUpdates.botId, connection.botId), eq(messengerUpdates.chatId, chatId), isNull(messengerUpdates.handledAt), IS_MESSAGE))
        .orderBy(asc(sql`${messengerUpdates.updateId}::numeric`)).limit(50);
      if (!rows.length) return;
      const updates = rows.map((r) => ({ ...r.update, beingHeard: r.beingHeard }));
      const last = rows.at(-1)!;
      // More may be coming: a thought split in three, a long text cut by the messenger.
      if (!commandOf(bodyOf(last.update)) && last.ageMs < timing.joinMs && rows[0]!.ageMs < timing.joinAtMostMs) {
        again = Math.max(20, timing.joinMs - last.ageMs);
        return;
      }
      handled = true;
      const chat = new Chat(tx, connection, chatId, after);
      const [link] = await tx.select().from(messengerLinks)
        .where(and(eq(messengerLinks.provider, provider), eq(messengerLinks.botId, connection.botId), eq(messengerLinks.externalUserId, updates[0]!.externalUserId)));
      const who = link ? await personWithAccess(link.userId, tx) : null;
      if (link && who) await person(chat, link, who, updates);
      else await stranger(chat, updates, !!link);
      // A link made on the way leaves the rest for the person it now has; so does a full page.
      if (after.linked.length || after.rest || (rows.length === 50 && !after.held)) again = 0;
    });
    if (after.hear) startHearing(after.hear);
    for (const id of after.stopped) stopHearing(id);
  } finally {
    if (after.room) leaveRoom();
  }
  for (const userId of after.linked) announceLinked(userId);
  for (const { userId, id } of after.seen) await markSeen({ userId }, [id]);
  for (const { userId, conversationId } of after.turns) {
    await queueNextTurn(conversationId);
    notify(userId, conversationId);
  }
  // A chat that only waits wakes nobody: the worker would look at it again at once, and again.
  if (handled && !after.held) wakeMessengers();
  return again;
}

/** The chats something waits in. */
export async function waitingChats(connection: ConnectionRow, except: string[]): Promise<string[]> {
  const rows = await getDb().db.selectDistinct({ chatId: messengerUpdates.chatId }).from(messengerUpdates).where(and(
    eq(messengerUpdates.provider, connection.provider), eq(messengerUpdates.botId, connection.botId), isNull(messengerUpdates.handledAt), IS_MESSAGE,
    ...(except.length ? [notInArray(messengerUpdates.chatId, except)] : []),
  )).limit(50);
  return rows.map((r) => r.chatId);
}

/** Handling failed: counted, and after a few times given up, so what is behind it is read. */
export async function handlingFailed(provider: string, chatId: string, e: unknown): Promise<void> {
  logger.error({ provider, ...errorKind(e) }, 'messenger update not handled');
  const { db } = getDb();
  const open = and(eq(messengerUpdates.provider, provider), eq(messengerUpdates.chatId, chatId), isNull(messengerUpdates.handledAt), IS_MESSAGE);
  await db.update(messengerUpdates).set({ attempts: sql`${messengerUpdates.attempts} + 1` }).where(open);
  const given = await db.update(messengerUpdates).set({ handledAt: sql`now()`, outcome: 'failed', body: null })
    .where(and(open, sql`${messengerUpdates.attempts} >= ${MAX_ATTEMPTS}`)).returning();
  if (!given.length) return;
  const connection = await liveConnection(provider);
  const [link] = await db.select().from(messengerLinks).where(and(eq(messengerLinks.provider, provider), eq(messengerLinks.externalUserId, given[0]!.externalUserId)));
  const who = link && await personWithAccess(link.userId);
  if (connection && link && who) {
    await enqueue(db, { connection, chatId, linkId: link.id, key: `failed:${given.at(-1)!.updateId}`, kind: 'note', texts: line(provider, say(botLocale(who.locale), 'broken')) });
  }
}
