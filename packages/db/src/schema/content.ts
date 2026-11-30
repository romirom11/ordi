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
import { pgTable, text, integer, jsonb, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { pk, timestamps, createdBy, version, deletedAt } from './_shared';
import { projects } from './projects';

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
