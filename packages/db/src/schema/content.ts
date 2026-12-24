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
import { pgTable, text, integer, jsonb, timestamp, boolean, index, uniqueIndex, primaryKey, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { pk, timestamps, createdBy, version, deletedAt, customFields } from './_shared';
import { projects } from './projects';
import { users, attachments } from './core';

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
  /** Null when a client approved it through a link: the link proves no person (plan 2026-12-24-004, KD8). */
  approverId: text('approver_id').references(() => users.id),
  reviewLinkId: text('review_link_id').references(() => contentReviewLinks.id, { onDelete: 'set null' }),
  /** The name typed on that page, if any. */
  clientName: text('client_name'),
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
  /** Null for a client's words left through a link. */
  authorId: text('author_id').references(() => users.id),
  reviewLinkId: text('review_link_id').references(() => contentReviewLinks.id, { onDelete: 'set null' }),
  clientName: text('client_name'),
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

/* ─────────────────────────────── Media library (U6) ─────────────────────────────── */

/**
 * An asset of a brand's media library: a cover, banner, card, screenshot or
 * video, with the networks and size it is made for. Its files are its
 * versions; the asset itself carries what people sort and find it by.
 * It answers to its brand's project, as the brand's publications do.
 */
export const contentAssets = pgTable('content_assets', {
  id: pk(),
  brandId: text('brand_id').notNull().references(() => contentBrands.id),
  title: text('title').notNull(),
  /** CONTENT_ASSET_TYPES: cover | banner | card | screenshot | video | other */
  type: text('type').notNull().default('other'),
  /** [networkId, …]: the networks it is made for. */
  networks: jsonb('networks').notNull().default([]),
  /** The label of one of those networks' size presets, when it is made to one. */
  sizePreset: text('size_preset'),
  width: integer('width'),
  height: integer('height'),
  /** [tag, …], free words. */
  tags: jsonb('tags').notNull().default([]),
  /** CONTENT_ASSET_STATUSES: draft | approved | in_use | archived */
  status: text('status').notNull().default('draft'),
  /** Where it is used now, as people say it: "X @romirom11 banner". */
  usedAt: text('used_at'),
  description: text('description').notNull().default(''),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  brandIdx: index('content_assets_brand_idx').on(t.brandId, t.updatedAt),
}));

/**
 * One file of an asset. A version is never changed or removed once
 * uploaded, only rejected with a reason, so a publication that pinned it
 * keeps exactly the file a person approved. Its attachment hangs off it
 * (entity type content_asset_version) and opens by the asset's rule
 * (core/file-access).
 */
export const contentAssetVersions = pgTable('content_asset_versions', {
  id: pk(),
  assetId: text('asset_id').notNull().references(() => contentAssets.id, { onDelete: 'cascade' }),
  /** 1, 2, 3… within the asset. */
  versionNo: integer('version_no').notNull(),
  attachmentId: text('attachment_id').notNull().references(() => attachments.id),
  comment: text('comment'),
  /** Set when someone rejected this version, with why. */
  rejectedReason: text('rejected_reason'),
  rejectedBy: text('rejected_by').references(() => users.id),
  rejectedAt: timestamp('rejected_at', { withTimezone: true }),
  createdBy: createdBy(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  assetNoIdx: uniqueIndex('content_asset_versions_asset_no_idx').on(t.assetId, t.versionNo),
  attachmentIdx: uniqueIndex('content_asset_versions_attachment_idx').on(t.attachmentId),
}));

/**
 * The media of a publication: asset versions, in order (R19). Pinned to a
 * version, so a newer version of the asset changes no publication until
 * someone attaches it. Part of what an approval covers (KD7).
 */
export const contentItemAssets = pgTable('content_item_assets', {
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  assetVersionId: text('asset_version_id').notNull().references(() => contentAssetVersions.id),
  position: integer('position').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.itemId, t.assetVersionId] }),
  versionIdx: index('content_item_assets_version_idx').on(t.assetVersionId),
}));

/**
 * Where an account publishes by itself (plan 2026-12-24-004, U5): for
 * Telegram a bot's token and the channel it posts to. One per account. The
 * token is encrypted and never leaves the API again; disconnecting forgets
 * it and keeps the row, so connecting another channel is known as such.
 */
export const contentChannels = pgTable('content_channels', {
  accountId: text('account_id').primaryKey().references(() => contentAccounts.id, { onDelete: 'cascade' }),
  /** CONTENT_CHANNEL_KINDS: telegram */
  kind: text('kind').notNull(),
  /** encrypt() output; null once disconnected. */
  token: text('token'),
  /** The channel's own id, which a renamed channel keeps. */
  chatId: text('chat_id').notNull(),
  title: text('title').notNull(),
  username: text('username'),
  botUsername: text('bot_username').notNull(),
  /** Since when it is this channel: an approval given before is not sent on its own (KD7). */
  connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
  connectedBy: text('connected_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
});

/**
 * Sending an approved publication: one row per approval, so an approval is
 * sent once whatever runs twice (KD6). `sending_step` is written before a
 * request leaves and cleared with its result; a row found with it set is one
 * whose outcome nobody knows, and ordi does not send it again.
 */
export const contentDeliveries = pgTable('content_deliveries', {
  id: pk(),
  approvalId: text('approval_id').notNull().references(() => contentItemApprovals.id, { onDelete: 'cascade' }),
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  accountId: text('account_id').notNull().references(() => contentAccounts.id, { onDelete: 'cascade' }),
  /** The channel it goes to, as connected when it was claimed. */
  chatId: text('chat_id').notNull(),
  /** CONTENT_DELIVERY_STATUSES: sending | waiting | published | failed | unknown */
  status: text('status').notNull().default('sending'),
  /** What is in the channel already: per step, the messages' ids and links. */
  sent: jsonb('sent').notNull().default([]),
  /** How many steps the publication takes; known once planned. */
  steps: integer('steps').notNull().default(0),
  sendingStep: integer('sending_step'),
  attempts: integer('attempts').notNull().default(0),
  /** With status waiting: when to try again. */
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  error: text('error'),
  /** Who runs it and since when: a run that died is taken over. */
  lease: text('lease'),
  leasedAt: timestamp('leased_at', { withTimezone: true }),
  /** Who pressed "Publish now"; null when it went at its time. */
  startedBy: text('started_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
}, (t) => ({
  approvalIdx: uniqueIndex('content_deliveries_approval_idx').on(t.approvalId),
  itemIdx: index('content_deliveries_item_idx').on(t.itemId),
  openIdx: index('content_deliveries_open_idx').on(t.status, t.nextAttemptAt),
}));

/**
 * The reminder to publish by hand (plan 2026-12-24-004, U3): one per
 * publication and time, claimed before it is queued, so any number of
 * workers and restarts still tell a person once.
 */
export const contentPublishReminders = pgTable('content_publish_reminders', {
  id: pk(),
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  /** The time it was reminded of: a publication planned anew is reminded of anew. */
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  ...timestamps,
}, (t) => ({
  itemTimeIdx: uniqueIndex('content_publish_reminders_item_time_idx').on(t.itemId, t.publishAt),
}));

/**
 * The tomorrow digest's ledger (U8, R23): one row per person and workspace-local
 * day it was sent for, claimed before the digest is queued, so a second tick,
 * a second worker or a restart never sends a person a second one that day.
 */
export const contentDigestRuns = pgTable('content_digest_runs', {
  id: pk(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** The workspace-local day the digest went out on (yyyy-MM-dd); it lists the day after. */
  localDate: text('local_date').notNull(),
  ...timestamps,
}, (t) => ({
  userDateIdx: uniqueIndex('content_digest_runs_user_date_idx').on(t.userId, t.localDate),
}));

/**
 * A client's approval without an account (plan 2026-12-24-004, U6, KD8): a
 * link to a batch of one brand's publications, of which its page shows those
 * in review. Looked up by the token's hash; the token itself is kept
 * encrypted, so the team can copy the link again.
 */
export const contentReviewLinks = pgTable('content_review_links', {
  id: pk(),
  brandId: text('brand_id').notNull().references(() => contentBrands.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  /** encrypt() output */
  token: text('token').notNull(),
  /** Whom it is for, in the team's words; not shown to the client. */
  label: text('label').notNull().default(''),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastOpenedAt: timestamp('last_opened_at', { withTimezone: true }),
  createdBy: createdBy(),
  ...timestamps,
}, (t) => ({
  brandIdx: index('content_review_links_brand_idx').on(t.brandId, t.createdAt),
}));

export const contentReviewLinkItems = pgTable('content_review_link_items', {
  linkId: text('link_id').notNull().references(() => contentReviewLinks.id, { onDelete: 'cascade' }),
  itemId: text('item_id').notNull().references(() => contentItems.id, { onDelete: 'cascade' }),
  position: integer('position').notNull().default(0),
}, (t) => ({
  pk: primaryKey({ columns: [t.linkId, t.itemId] }),
  itemIdx: index('content_review_link_items_item_idx').on(t.itemId),
}));
