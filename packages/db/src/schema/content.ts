/**
 * Content planning (plan 2026-11-30-001).
 *
 * A brand (Solovei, Ordi, Personal) belongs to a project, and that project is
 * who may see it: membership, guests and private projects work as they do
 * for tasks (KD3). The brand card is what a writer – person or agent – reads
 * before writing: positioning, tone, what never to say, which facts hold.
 *
 * Networks (X, LinkedIn…) are workspace data with their character limit and
 * image size presets; an account is one handle on one network, owned by a
 * brand. Rubrics are per brand, each with the share of publications it aims
 * for. Accounts, rubrics and networks are archived, never deleted: later
 * publications point at them.
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, integer, jsonb, timestamp, boolean, index, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { pk, timestamps, createdBy, version, deletedAt, customFields } from './_shared';
import { projects } from './projects';
import { users } from './core';

export const contentNetworks = pgTable('content_networks', {
  id: pk(),
  /** CONTENT_NETWORK_KINDS: x | linkedin | instagram | telegram | … | other */
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  /** Characters per part – a post, or each part of a thread. Null: no limit. */
  charLimit: integer('char_limit'),
  /** [{ label, width, height }] – the sizes images for this network are made in. */
  sizePresets: jsonb('size_presets').notNull().default([]),
  position: integer('position').notNull().default(0),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  ...timestamps,
  version: version(),
});

export const contentBrands = pgTable('content_brands', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id),
  name: text('name').notNull(),
  color: text('color').notNull().default('#6b7280'),
  language: text('language').notNull().default('uk'),
  positioning: text('positioning').notNull().default(''),
  audience: text('audience').notNull().default(''),
  tone: text('tone').notNull().default(''),
  bannedTopics: jsonb('banned_topics').notNull().default([]),
  bannedWords: jsonb('banned_words').notNull().default([]),
  bannedSymbols: jsonb('banned_symbols').notNull().default([]),
  neverMention: jsonb('never_mention').notNull().default([]),
  numberRules: text('number_rules').notNull().default(''),
  /** [{ id, text, sourceUrl, confirmed }] – edited with the card, as one version. */
  facts: jsonb('facts').notNull().default([]),
  position: integer('position').notNull().default(0),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  projectIdx: index('content_brands_project_idx').on(t.projectId),
  // Unique within a project, not the workspace: a workspace-wide rule would
  // tell anyone creating a brand the names of brands in projects they
  // cannot open.
  nameLiveIdx: uniqueIndex('content_brands_project_name_live_idx').on(t.projectId, sql`lower(${t.name})`).where(sql`deleted_at is null`),
}));

export const contentAccounts = pgTable('content_accounts', {
  id: pk(),
  brandId: text('brand_id').notNull().references(() => contentBrands.id, { onDelete: 'cascade' }),
  networkId: text('network_id').notNull().references(() => contentNetworks.id),
  handle: text('handle').notNull(),
  url: text('url'),
  /** personal | page */
  kind: text('kind').notNull().default('page'),
  position: integer('position').notNull().default(0),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
}, (t) => ({
  brandIdx: index('content_accounts_brand_idx').on(t.brandId),
}));

export const contentRubrics = pgTable('content_rubrics', {
  id: pk(),
  brandId: text('brand_id').notNull().references(() => contentBrands.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  /** Percent of the brand's publications this rubric aims for; null when it has no target. */
  targetShare: integer('target_share'),
  color: text('color').notNull().default('#6b7280'),
  position: integer('position').notNull().default(0),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
}, (t) => ({
  brandIdx: index('content_rubrics_brand_idx').on(t.brandId),
}));

/**
 * A publication (U2): one item for one account (KD4), with its text in
 * ordered parts. Its brand is its account's, copied here so the calendar
 * and every access check filter by brand without a join. Statuses and their
 * moves are fixed in code (@ordi/shared CONTENT_ITEM_TRANSITIONS).
 */
export const contentItems = pgTable('content_items', {
  id: pk(),
  brandId: text('brand_id').notNull().references(() => contentBrands.id),
  accountId: text('account_id').notNull().references(() => contentAccounts.id),
  /** CONTENT_ITEM_TYPES: post | thread | repost | quote | comment | reply_batch */
  type: text('type').notNull().default('post'),
  /** CONTENT_ITEM_STATUSES */
  status: text('status').notNull().default('draft'),
  /** The status a paused publication left, and resumes to. */
  pausedFrom: text('paused_from'),
  publishAt: timestamp('publish_at', { withTimezone: true }),
  /** The IANA zone publishAt is planned in. */
  timezone: text('timezone').notNull().default('Europe/Kyiv'),
  topic: text('topic').notNull().default(''),
  mediaNote: text('media_note'),
  blocker: text('blocker'),
  /** [url, …]: where the facts in the text come from. */
  sources: jsonb('sources').notNull().default([]),
  targetUrl: text('target_url'),
  publishedUrl: text('published_url'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  assigneeId: text('assignee_id').references(() => users.id),
  rubricId: text('rubric_id').references(() => contentRubrics.id),
  /**
   * The idea it was made from (U5). The constraint is added NOT VALID
   * (migration 0066): rows written before the idea bank existed are left
   * as they are, every new value must name an idea.
   */
  ideaId: text('idea_id').references((): AnyPgColumn => contentIdeas.id),
  /** The publication this one was duplicated from, for another account. */
  siblingOf: text('sibling_of').references((): AnyPgColumn => contentItems.id),
  externalKey: text('external_key'),
  /**
   * The fingerprint of what upsert_content last wrote (U4): its fields as
   * they stood after that write. A row whose fields no longer hash to it was
   * changed another way since, so the next upsert refuses without force.
   * Null: never written by an upsert.
   */
  upsertFingerprint: text('upsert_fingerprint'),
  /** Set when returned with a correction; cleared by the next submit. */
  returned: boolean('returned').notNull().default(false),
  /** When it first went to review: a guest reads the comments from here on (KD3). */
  firstSubmittedAt: timestamp('first_submitted_at', { withTimezone: true }),
  customFields: customFields(),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  brandPublishIdx: index('content_items_brand_publish_idx').on(t.brandId, t.publishAt),
  statusIdx: index('content_items_status_idx').on(t.status),
  externalKeyIdx: uniqueIndex('content_items_brand_external_key_live_idx').on(t.brandId, t.externalKey)
    .where(sql`deleted_at is null and external_key is not null`),
}));

/** The text of a publication, part by part; replaced as a whole on every edit. */
export const contentItemParts = pgTable('content_item_parts', {
  id: pk(),
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  /** Plain text, as the network gets it; line breaks kept. */
  body: text('body').notNull().default(''),
}, (t) => ({
  itemIdx: uniqueIndex('content_item_parts_item_position_idx').on(t.itemId, t.position),
}));

/** Every text a publication has had: one row per change to its parts (R6). */
export const contentItemVersions = pgTable('content_item_versions', {
  id: pk(),
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  /** [{ body }, …] as the parts stood after the change. */
  parts: jsonb('parts').notNull(),
  authorId: text('author_id').references(() => users.id),
  /**
   * The agent run that wrote this text (U4), or null when a person wrote it in
   * a session. A personal assistant runs under its owner's user id, so the
   * author alone does not tell the owner's own hand from the assistant's.
   * Kept as plain text, without a reference, so the record outlives the run.
   */
  runId: text('run_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  itemIdx: index('content_item_versions_item_idx').on(t.itemId, t.createdAt),
}));

/**
 * What a person approved (KD7): the parts, account, type, time and target,
 * and its hash. The newest row of an approved publication is its live
 * snapshot, the one the publisher agent posts and marks published against.
 */
export const contentItemApprovals = pgTable('content_item_approvals', {
  id: pk(),
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  approverId: text('approver_id').notNull().references(() => users.id),
  snapshot: jsonb('snapshot').notNull(),
  /** SHA-256 (hex) of the snapshot's canonical JSON. */
  snapshotHash: text('snapshot_hash').notNull(),
  /** The item's version the person approved. */
  itemVersion: integer('item_version').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  itemIdx: index('content_item_approvals_item_idx').on(t.itemId, t.createdAt),
}));

/**
 * Comments on a publication. Task comments hang off tasks by a non-null FK,
 * so publications keep their own (KD2). A review comment is the one a
 * return with a correction leaves.
 */
export const contentItemComments = pgTable('content_item_comments', {
  id: pk(),
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  authorId: text('author_id').notNull().references(() => users.id),
  /** The client the author wrote through ("Codex"), as task comments keep it. */
  via: text('via'),
  /** Rich text (tiptap JSON), as task comments store it. */
  body: jsonb('body').notNull().default({}),
  /** CONTENT_COMMENT_KINDS: comment | review */
  kind: text('kind').notNull().default('comment'),
  reactions: jsonb('reactions').notNull().default({}),
  editedAt: timestamp('edited_at', { withTimezone: true }),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  itemIdx: index('content_item_comments_item_idx').on(t.itemId, t.createdAt),
}));

/**
 * The idea bank (U5, R15): topics a person or an agent proposes for a brand,
 * before anyone writes them. Internal working material: a guest of the
 * brand's project never sees one (KD3). "Make a publication" turns an idea
 * into a publication and marks it taken; the two point at each other.
 */
export const contentIdeas = pgTable('content_ideas', {
  id: pk(),
  brandId: text('brand_id').notNull().references(() => contentBrands.id),
  /** One of the brand's rubrics, or none yet. */
  rubricId: text('rubric_id').references(() => contentRubrics.id),
  topic: text('topic').notNull(),
  description: text('description').notNull().default(''),
  sourceUrl: text('source_url'),
  /** CONTENT_IDEA_PRIORITIES: low | medium | high */
  priority: text('priority').notNull().default('medium'),
  /** Who came up with it: a person or an agent user. */
  proposedBy: text('proposed_by').references(() => users.id),
  /** CONTENT_IDEA_STATUSES: new | taken | dropped */
  status: text('status').notNull().default('new'),
  /** The publication it became; set with status taken. */
  contentItemId: text('content_item_id').references((): AnyPgColumn => contentItems.id),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  brandStatusIdx: index('content_ideas_brand_status_idx').on(t.brandId, t.status),
  itemIdx: index('content_ideas_content_item_idx').on(t.contentItemId),
}));
