/**
 * The ordi assistant in messengers (plan 2026-12-24-006, KTD5): the
 * workspace's bot, who linked which account, what came in and what went out.
 * A conversation there is an ordinary assistant conversation with a
 * `channel` (assistant.ts).
 *
 * No table here has a `version`: the poller writes its lease and offset every
 * few seconds, and that is no edit of anybody's.
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, integer, bigint, jsonb, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { pk, timestamps } from './_shared';
import { users } from './core';
import { assistantConversations } from './assistant';

/** The bot people talk to: one per provider. A disconnected one keeps its row, without its token, so its links return with it. */
export const messengerConnections = pgTable('messenger_connections', {
  id: pk(),
  provider: text('provider').notNull(),
  /** Encrypted; null once disconnected. */
  token: text('token'),
  /** The bot's own id at the provider: updates, links and messages belong to it. */
  botId: text('bot_id').notNull(),
  botUsername: text('bot_username').notNull().default(''),
  botName: text('bot_name').notNull().default(''),
  /** polling | webhook */
  mode: text('mode').notNull().default('polling'),
  /** SHA-256 of the secret the provider sends with each webhook call. */
  webhookSecretHash: text('webhook_secret_hash'),
  /** ok | conflict | refused | unreachable */
  health: text('health').notNull().default('ok'),
  lastError: text('last_error'),
  lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  /** The next update to ask for. Written only with the updates before it, under the lease (KTD6). */
  updateOffset: bigint('update_offset', { mode: 'number' }).notNull().default(0),
  /** The worker that polls now, and until when. */
  leaseOwner: text('lease_owner'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  connectedBy: text('connected_by'),
  connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
  ...timestamps,
}, (t) => ({
  providerIdx: uniqueIndex('messenger_connections_provider_idx').on(t.provider),
}));

/** One messenger account is one person's, and a person has one per provider. */
export const messengerLinks = pgTable('messenger_links', {
  id: pk(),
  provider: text('provider').notNull(),
  /** The bot it was linked through: another bot does not inherit it. */
  botId: text('bot_id').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  externalUserId: text('external_user_id').notNull(),
  chatId: text('chat_id').notNull(),
  name: text('name').notNull().default(''),
  username: text('username'),
  /** Where the next message goes, until /new or a long silence. */
  conversationId: text('conversation_id').references(() => assistantConversations.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  accountIdx: uniqueIndex('messenger_links_account_idx').on(t.provider, t.externalUserId),
  personIdx: uniqueIndex('messenger_links_person_idx').on(t.provider, t.userId),
}));

/** One-time codes a person links with (KD5): only their hash is kept. */
export const messengerLinkCodes = pgTable('messenger_link_codes', {
  id: pk(),
  provider: text('provider').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  hashIdx: uniqueIndex('messenger_link_codes_hash_idx').on(t.codeHash),
  userIdx: index('messenger_link_codes_user_idx').on(t.userId),
}));

/**
 * The inbox: every update of a private chat, stored before the provider is
 * told it arrived and handled once (R15). Without its body once handled; the
 * row stays a while, to recognise a repeat and to count what an account sent.
 */
export const messengerUpdates = pgTable('messenger_updates', {
  id: pk(),
  provider: text('provider').notNull(),
  botId: text('bot_id').notNull(),
  updateId: text('update_id').notNull(),
  externalUserId: text('external_user_id').notNull(),
  chatId: text('chat_id').notNull(),
  /** The adapter's reading of it (InboundMessage); null once handled. */
  body: jsonb('body'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  handledAt: timestamp('handled_at', { withTimezone: true }),
  /** What came of it: turn, command, linked, bad_code, stranger, limited, refused, failed… */
  outcome: text('outcome'),
  attempts: integer('attempts').notNull().default(0),
}, (t) => ({
  updateIdx: uniqueIndex('messenger_updates_update_idx').on(t.provider, t.botId, t.updateId),
  openIdx: index('messenger_updates_open_idx').on(t.chatId, t.receivedAt).where(sql`handled_at is null`),
  accountIdx: index('messenger_updates_account_idx').on(t.externalUserId, t.receivedAt),
}));

/**
 * The outbox: one row per message sent (KTD7), claimed before it is sent. A
 * row goes out only while its person may still read it, checked at that
 * moment; its text is erased once it has gone.
 */
export const messengerMessages = pgTable('messenger_messages', {
  id: pk(),
  provider: text('provider').notNull(),
  botId: text('bot_id').notNull(),
  chatId: text('chat_id').notNull(),
  /** Whose account it goes to. Null: the one line an account that is not linked gets. */
  linkId: text('link_id').references(() => messengerLinks.id, { onDelete: 'cascade' }),
  /** What it is for, once: `answer:<run>:<part>`, `reply:<update>`. */
  key: text('key').notNull(),
  /** answer: a turn's, sent again when nobody knows whether it arrived. note: anything else, which is not. */
  kind: text('kind').notNull().default('note'),
  conversationId: text('conversation_id').references(() => assistantConversations.id, { onDelete: 'cascade' }),
  runId: text('run_id'),
  /** Its place among the parts of one long answer. */
  part: integer('part').notNull().default(0),
  /** { html, plain }; null once it is settled. */
  body: jsonb('body'),
  /** pending | sending | sent | unknown | failed | dropped */
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  lastError: text('last_error'),
  /** The provider's id of the message: a reply to it goes on in its conversation. */
  externalMessageId: text('external_message_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  updatedAt: timestamps.updatedAt,
}, (t) => ({
  keyIdx: uniqueIndex('messenger_messages_key_idx').on(t.provider, t.chatId, t.key),
  openIdx: index('messenger_messages_open_idx').on(t.nextAttemptAt).where(sql`status in ('pending', 'sending')`),
  replyIdx: index('messenger_messages_reply_idx').on(t.linkId, t.externalMessageId),
}));
