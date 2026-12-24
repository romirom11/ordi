/**
 * Agents that review pull requests (plan 2026-12-24-001, U2): a project's
 * settings, and one row per review – asked for, running, finished, or refused
 * with the reason.
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, integer, boolean, jsonb, numeric, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { pk, timestamps, version } from './_shared';
import { users } from './core';
import { projects } from './projects';
import { gitPullRequests } from './integrations';

/** A project's own rules for reviews. No row means the defaults: no agent, review off. */
export const codeReviewSettings = pgTable('code_review_settings', {
  projectId: text('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  agentUserId: text('agent_user_id').references(() => users.id, { onDelete: 'set null' }),
  /** Automatic review. A person can ask for one with this off, as long as an agent is set. */
  reviewEnabled: boolean('review_enabled').notNull().default(false),
  /**
   * When automatic review was last switched on. A repository bound to several
   * projects is reviewed by the one that switched it on first, unless the
   * pull request names a task of another.
   */
  reviewEnabledAt: timestamp('review_enabled_at', { withTimezone: true }),
  /**
   * Reacting to failed checks (U4), apart from reviews: with the same agent,
   * instructions and budget. The time says which project of a shared
   * repository does it, as above.
   */
  ciEnabled: boolean('ci_enabled').notNull().default(false),
  ciEnabledAt: timestamp('ci_enabled_at', { withTimezone: true }),
  /** Added plus deleted lines, as the forge counts them; a larger pull request is skipped. */
  maxChangedLines: integer('max_changed_lines').notNull().default(3000),
  monthlyBudgetUsd: numeric('monthly_budget_usd', { precision: 10, scale: 2 }).notNull().default('25'),
  maxRunUsd: numeric('max_run_usd', { precision: 10, scale: 2 }).notNull().default('2'),
  /** What this project's reviewer should pay attention to. */
  instructions: text('instructions').notNull().default(''),
  ...timestamps,
  version: version(),
});

export const pullRequestReviews = pgTable('pull_request_reviews', {
  id: pk(),
  pullRequestId: text('pull_request_id').notNull().references(() => gitPullRequests.id, { onDelete: 'cascade' }),
  /** The project that reviews: its agent, its budget, its task and knowledge base. */
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  /** The commit reviewed. Follows the head while the review waits in the queue. */
  headSha: text('head_sha').notNull(),
  trigger: text('trigger').notNull(), // auto | manual
  requestedBy: text('requested_by'),
  agentUserId: text('agent_user_id').references(() => users.id, { onDelete: 'set null' }),
  status: text('status').notNull().default('queued'), // queued | running | done | skipped | failed
  /** Why it was skipped, failed, or finished without being posted (REVIEW_REASONS). */
  reason: text('reason'),
  /**
   * full: one pass with the task and the knowledge base (a private
   * repository). code: the diff alone is reviewed and posted, and the
   * comparison with the task is a second pass that stays in ordi.
   */
  context: text('context'),
  /** The run that reads the code, and for `code` the one that compares with the task (agent_runs.id, plain ids). */
  runId: text('run_id'),
  taskRunId: text('task_run_id'),
  /**
   * The pull request as the forge gave it when the run was prepared: its
   * text and its changed files. The brief is built from it and the findings
   * are placed on its lines. Cleared when the review ends.
   */
  snapshot: jsonb('snapshot'),
  summary: text('summary'),
  /** Null until the agent has reported; then the new findings, possibly none. */
  findings: jsonb('findings'),
  /** How the change compares with the task; null while it is not known. */
  comparison: jsonb('comparison'),
  /**
   * Posting once (R37). The claim is taken before the forge is called and
   * holds for a couple of minutes; whoever takes it over looks for the
   * review's marker on the forge first. post_finished_at says the matter is
   * closed, posted or not.
   */
  postClaimedAt: timestamp('post_claimed_at', { withTimezone: true }),
  postAttempts: integer('post_attempts').notNull().default(0),
  postFinishedAt: timestamp('post_finished_at', { withTimezone: true }),
  postedUrl: text('posted_url'),
  forgeId: text('forge_id'),
  /** When the agent told the task about it: at most once. */
  taskCommentedAt: timestamp('task_commented_at', { withTimezone: true }),
  /**
   * What became of the findings, when the pull request is an agent's own
   * (R28-R31): waiting (the author is working) | sent | needs_person (both
   * rounds are used) | not_sent, with the reason. Null: nobody's agent wrote
   * the pull request, or there is nothing to fix.
   */
  followUp: text('follow_up'),
  followUpReason: text('follow_up_reason'),
  /** The author's latest run for this review (agent_runs.id, a plain id). */
  followUpRunId: text('follow_up_run_id'),
  /** While it waits: the person who asked for it by hand. */
  followUpAskedBy: text('follow_up_asked_by'),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  ...timestamps,
}, (t) => ({
  /** One review of a pull request at a time (R10): commits pushed meanwhile are taken by it or by the next. */
  activeIdx: uniqueIndex('pull_request_reviews_active_idx').on(t.pullRequestId)
    .where(sql`status in ('queued', 'running')`),
  pullRequestIdx: index('pull_request_reviews_pr_idx').on(t.pullRequestId, t.createdAt),
  projectIdx: index('pull_request_reviews_project_idx').on(t.projectId, t.createdAt),
  waitingIdx: index('pull_request_reviews_waiting_idx').on(t.pullRequestId).where(sql`follow_up = 'waiting'`),
}));

/**
 * A failed build of a pull request (U4, R32-R35): one row per commit whose
 * checks failed while a project reacts to them, whatever comes of it. Not a
 * kind of review: it is once per commit, never follows the head, and is
 * never posted.
 */
export const pullRequestBuilds = pgTable('pull_request_builds', {
  id: pk(),
  pullRequestId: text('pull_request_id').notNull().references(() => gitPullRequests.id, { onDelete: 'cascade' }),
  /** The project that reacts: its agent, its budget, its task. */
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  /** The commit whose checks failed. */
  headSha: text('head_sha').notNull(),
  status: text('status').notNull().default('waiting'), // waiting | queued | running | done | sent | skipped | failed (BUILD_STATUSES)
  /** Why it was skipped or failed (BUILD_REASONS). */
  reason: text('reason'),
  /**
   * When the forge is asked again. Whoever takes the row moves it on, which
   * is its claim: after a crash the row is due again. Null while it waits
   * for the author's run to end.
   */
  dueAt: timestamp('due_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  /** The agent that reads the logs; null while nobody does, or when the author fixes it. */
  agentUserId: text('agent_user_id').references(() => users.id, { onDelete: 'set null' }),
  /** Its run (agent_runs.id, a plain id). */
  runId: text('run_id'),
  /** The failing checks, each by its name and page. */
  checks: jsonb('checks').notNull().default([]),
  /** What the run was given: the excerpts of the logs and the diff. Cleared when it ends. */
  snapshot: jsonb('snapshot'),
  /** What the agent found (BuildReport). */
  report: jsonb('report'),
  /** When the agent told the task about it: at most once. */
  taskCommentedAt: timestamp('task_commented_at', { withTimezone: true }),
  /** What became of it with the pull request's author, an agent: as on a review. */
  followUp: text('follow_up'),
  followUpReason: text('follow_up_reason'),
  followUpRunId: text('follow_up_run_id'),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  ...timestamps,
}, (t) => ({
  /** Once per commit (R32). */
  commitIdx: uniqueIndex('pull_request_builds_commit_idx').on(t.pullRequestId, t.headSha),
  projectIdx: index('pull_request_builds_project_idx').on(t.projectId, t.createdAt),
  openIdx: index('pull_request_builds_open_idx').on(t.dueAt).where(sql`status in ('waiting', 'queued', 'running')`),
}));
