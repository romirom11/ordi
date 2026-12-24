/**
 * The ordi assistant (plan 2026-11-28-001, R17-R28, KTD8). A conversation
 * belongs to one person and nobody else reads it; each turn is an agent run
 * of the conversation (agent_runs.subject = 'conversation') whose token acts
 * as that person. Messages are rows written as the turn is queued and as it
 * ends, so the conversation list never replays a run's event log.
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, integer, boolean, jsonb, numeric, index, uniqueIndex, primaryKey } from 'drizzle-orm/pg-core';
import { pk, timestamps, version } from './_shared';
import { users } from './core';

export const assistantConversations = pgTable('assistant_conversations', {
  id: pk(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /**
   * chat: a conversation in the panel. text: one text asked for in an editor
   * (plan 2026-12-24-004, U2): a single turn with no tools, counted and
   * limited like any other, that the panel never lists.
   */
  kind: text('kind').notNull().default('chat'),
  title: text('title').notNull().default(''),
  /** 'auto' until the person renames it: the cheap model's title never replaces theirs. */
  titleSource: text('title_source').notNull().default('auto'),
  /** The runtime session each turn resumes (R21). */
  sessionId: text('session_id'),
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
  /** When the owner last had it open: an answer written since is news. */
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  /**
   * The messenger it is held in (plan 2026-12-24-006, KD6), or null. It keeps
   * the messenger's restrictions wherever it is continued.
   */
  channel: text('channel'),
  /** The messenger no longer reaches it: its account was unlinked, or amounts it may hold were switched off. */
  channelDetachedAt: timestamp('channel_detached_at', { withTimezone: true }),
  ...timestamps,
  version: version(),
}, (t) => ({
  ownerIdx: index('assistant_conversations_owner_idx').on(t.ownerId, t.lastMessageAt),
}));

export const assistantMessages = pgTable('assistant_messages', {
  id: pk(),
  conversationId: text('conversation_id').notNull().references(() => assistantConversations.id, { onDelete: 'cascade' }),
  /** user | assistant | notice (ordi's note of a decided proposal, which the next turn reads). */
  role: text('role').notNull(),
  text: text('text').notNull().default(''),
  /**
   * user and notice: queued (waiting for the turn running now), sent (part of
   * a turn) or cancelled (Stop came first). assistant: sent, failed or cancelled.
   */
  status: text('status').notNull().default('sent'),
  /** The turn that read it, or that answered it. */
  runId: text('run_id'),
  /** The page a message was sent from (R22): { entityType, entityId, label }. */
  page: jsonb('page'),
  /**
   * A notice's proposal and decision: { proposalId, status }. A message from a
   * messenger: { channel } and, with somebody else's text, { quote }.
   */
  meta: jsonb('meta').notNull().default({}),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  conversationIdx: index('assistant_messages_conversation_idx').on(t.conversationId, t.createdAt),
  queuedIdx: index('assistant_messages_queued_idx').on(t.conversationId).where(sql`status = 'queued'`),
}));

/**
 * The workspace's assistant (R24, R25): one row, id 'workspace'. Off until a
 * holder of agents.manage turns it on, since every turn spends the
 * workspace's Claude credential.
 */
export const assistantSettings = pgTable('assistant_settings', {
  id: text('id').primaryKey().default('workspace'),
  enabled: boolean('enabled').notNull().default(false),
  /** Per person and calendar month (UTC); null = no limit. */
  monthlyTurnLimit: integer('monthly_turn_limit'),
  monthlyCostLimitUsd: numeric('monthly_cost_limit_usd', { precision: 10, scale: 2 }),
  /** Whether a messenger conversation may read amounts of money (plan 2026-12-24-006, KD7). */
  messengerAmounts: boolean('messenger_amounts').notNull().default(false),
  updatedBy: text('updated_by'),
  ...timestamps,
  version: version(),
});

/**
 * A skill (plan 2026-12-24-003, R23): an instruction saved under a name, that
 * its owner – or, once shared, anyone in the workspace – runs again with their
 * own access. It outlives its owner's account being switched off.
 */
export const assistantSkills = pgTable('assistant_skills', {
  id: pk(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  instruction: text('instruction').notNull(),
  shared: boolean('shared').notNull().default(false),
  ...timestamps,
  version: version(),
}, (t) => ({
  // One name, one skill of a person's: "run my weekly review" means one thing.
  ownerNameIdx: uniqueIndex('assistant_skills_owner_name_idx').on(t.ownerId, sql`lower(${t.name})`),
  sharedIdx: index('assistant_skills_shared_idx').on(t.name).where(sql`shared`),
}));

/**
 * Whose skill of somebody else's the person has read and agreed to run, and
 * which version of it: a shared skill works with the rights of whoever runs
 * it, so they see what it says first, and again once it changed.
 */
export const assistantSkillConsents = pgTable('assistant_skill_consents', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  skillId: text('skill_id').notNull().references(() => assistantSkills.id, { onDelete: 'cascade' }),
  skillVersion: integer('skill_version').notNull(),
  ...timestamps,
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.skillId] }) }));

/**
 * Dictation for the assistant (plan 2026-12-24-006, U1): the workspace's own
 * transcription, one row, id 'workspace'. Off until a holder of agents.manage
 * connects a provider, since recordings leave ordi for it. No recording and
 * no text of one is stored anywhere.
 */
export const assistantVoiceSettings = pgTable('assistant_voice_settings', {
  id: text('id').primaryKey().default('workspace'),
  enabled: boolean('enabled').notNull().default(false),
  /** openai, or custom: an address that speaks the same API. */
  provider: text('provider').notNull().default('openai'),
  /** For custom only, up to and including its /v1. */
  baseUrl: text('base_url'),
  model: text('model').notNull(),
  /** AES-GCM, never returned; a server of one's own may need none. */
  secret: text('secret'),
  /** When the provider last answered a check with these settings. */
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  updatedBy: text('updated_by'),
  ...timestamps,
  version: version(),
});
