/**
 * Suggestions (plan 2026-12-24-003, KTD1): what a check noticed, for one
 * person. Facts are stored, words are not: the check's describe() writes them
 * when the row is read (apps/api/src/domains/suggestions).
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, integer, jsonb, index, primaryKey, uniqueIndex } from 'drizzle-orm/pg-core';
import { pk, timestamps } from './_shared';
import { users } from './core';

export const suggestions = pgTable('suggestions', {
  id: pk(),
  /** The check that made it (checks/index.ts). A kind no longer there is never shown. */
  kind: text('kind').notNull(),
  subjectType: text('subject_type').notNull(),
  subjectId: text('subject_id').notNull(),
  /** The subject's id, or finer when one record gives several (a client and a currency). */
  subjectKey: text('subject_key').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** What a read checks: the project (its row may be gone, so no foreign key), the least role on it, and the permissions. */
  projectId: text('project_id'),
  projectRole: text('project_role').notNull().default('viewer'),
  permissions: jsonb('permissions').$type<string[]>().notNull().default([]),
  facts: jsonb('facts').$type<Record<string, unknown>>().notNull().default({}),
  /** What would be news: once decided, it stays silent until this changes. */
  fingerprint: text('fingerprint').notNull(),
  score: integer('score').notNull().default(0),
  status: text('status').notNull().default('open'), // SUGGESTION_STATUSES
  /** { [actionId]: { [fieldKey]: text } }: the values the person changed. */
  edits: jsonb('edits').$type<Record<string, Record<string, string>>>().notNull().default({}),
  /** The person's local day it last had a place on, and how many days it has had one. */
  shownOn: text('shown_on'),
  shownDays: integer('shown_days').notNull().default(0),
  /** When it first competed for a place. Until then nobody is told of it (R13). */
  offeredAt: timestamp('offered_at', { withTimezone: true }),
  seenAt: timestamp('seen_at', { withTimezone: true }),
  snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  /** The accepted action, and what came of it: done | unknown; null while it runs. */
  action: text('action'),
  outcome: text('outcome'),
  result: text('result'),
  error: text('error'),
  ...timestamps,
}, (t) => ({
  /** R9: one open suggestion per record and reason, whoever has it. */
  liveIdx: uniqueIndex('suggestions_live_idx').on(t.kind, t.subjectKey).where(sql`status in ('open', 'snoozed')`),
  userIdx: index('suggestions_user_idx').on(t.userId, t.status),
  userDayIdx: index('suggestions_user_day_idx').on(t.userId, t.shownOn).where(sql`shown_on is not null`),
  decidedIdx: index('suggestions_decided_idx').on(t.kind, t.subjectKey, t.decidedAt).where(sql`status in ('accepted', 'dismissed')`),
}));

/**
 * A suggestion a messenger brought its person on a day (plan 2026-12-24-006,
 * R19): it does not come to them again that day, whichever messenger they
 * have, and it counts toward the day's limit. Apart from the message, which
 * goes when the account is unlinked. Written before it is sent, and taken back
 * when it certainly was not.
 */
export const suggestionDeliveries = pgTable('suggestion_deliveries', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  suggestionId: text('suggestion_id').notNull().references(() => suggestions.id, { onDelete: 'cascade' }),
  /** The person's local day (suggestions.shown_on). */
  day: text('day').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.day, t.suggestionId] }),
  suggestionIdx: index('suggestion_deliveries_suggestion_idx').on(t.suggestionId),
}));
