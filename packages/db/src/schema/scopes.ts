/**
 * The scope of a quote or a project, and what the client asked for since
 * (plan 2026-12-24-005, U3). Tables of their own, not columns on the task, the
 * comment or the intake item: those rows go whole to a project's guests, and
 * a verdict is never theirs to see (KD7).
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, boolean, integer, jsonb, timestamp, index, uniqueIndex, check } from 'drizzle-orm/pg-core';
import { pk, timestamps, createdBy, version } from './_shared';
import { projects, tasks } from './projects';
import { quotes } from './finance';

/** What was agreed. A project made from a quote gets a copy, never a link to the quote's. */
export const scopes = pgTable('scopes', {
  id: pk(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  quoteId: text('quote_id').references(() => quotes.id, { onDelete: 'cascade' }),
  /** Rounds of revisions agreed; null: no number was agreed. */
  revisions: integer('revisions'),
  /** A project's: compare what comes in without being asked. */
  autoCheck: boolean('auto_check').notNull().default(true),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
}, (t) => ({
  projectIdx: uniqueIndex('scopes_project_idx').on(t.projectId),
  quoteIdx: uniqueIndex('scopes_quote_idx').on(t.quoteId),
  ownerCheck: check('scopes_owner_check', sql`(${t.projectId} is null) <> (${t.quoteId} is null)`),
}));

export const scopeLines = pgTable('scope_lines', {
  id: pk(),
  scopeId: text('scope_id').notNull().references(() => scopes.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(), // included | excluded
  text: text('text').notNull(),
  position: integer('position').notNull().default(0),
}, (t) => ({
  scopeIdx: index('scope_lines_scope_idx').on(t.scopeId, t.position),
  kindCheck: check('scope_lines_kind_check', sql`${t.kind} in ('included', 'excluded')`),
}));

/** One thing the client asked for, one row per record it came in. */
export const clientRequests = pgTable('client_requests', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  source: text('source').notNull(), // ScopeRequestSource
  /** The intake item, the comment or the task; its own id when written down by hand. */
  sourceId: text('source_id').notNull(),
  /** The task it is about, once there is one. */
  taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
  /** What the client wrote, as it was then: the task may be rewritten since. */
  title: text('title').notNull().default(''),
  text: text('text').notNull().default(''),
  requester: text('requester'),
  verdict: text('verdict'), // ScopeVerdictKind; null: not compared yet
  verdictBy: text('verdict_by'), // ai | person
  /** The person who answered, or whose agent compared; null for ordi's own comparison. */
  decidedBy: text('decided_by'),
  /** The line it rests on and its words at that time: an edit of the scope changes neither the words nor the verdict. */
  lineId: text('line_id').references(() => scopeLines.id, { onDelete: 'set null' }),
  lineKind: text('line_kind'),
  lineText: text('line_text'),
  reason: text('reason'),
  /** Why there is no better verdict: the parser's problem, or `failed`. */
  problem: text('problem'),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  isRevision: boolean('is_revision').notNull().default(false),
  /** open | accepted (it will be done) | change_order | declined */
  status: text('status').notNull().default('open'),
  /** The text turn comparing it now, with the lines as the model got them. */
  turnId: text('turn_id'),
  turnLines: jsonb('turn_lines').$type<{ id: string; kind: 'included' | 'excluded'; text: string }[]>(),
  /** Comparisons that started by themselves, for the limits (scope/comparison.ts). */
  autoTurns: integer('auto_turns').notNull().default(0),
  autoTurnAt: timestamp('auto_turn_at', { withTimezone: true }),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
}, (t) => ({
  sourceIdx: uniqueIndex('client_requests_source_idx').on(t.source, t.sourceId),
  projectIdx: index('client_requests_project_idx').on(t.projectId, t.createdAt),
  taskIdx: index('client_requests_task_idx').on(t.taskId),
  turnIdx: index('client_requests_turn_idx').on(t.turnId).where(sql`turn_id is not null`),
  statusCheck: check('client_requests_status_check', sql`${t.status} in ('open', 'accepted', 'change_order', 'declined')`),
}));
