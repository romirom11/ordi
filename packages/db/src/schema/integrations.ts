import { pgTable, text, timestamp, jsonb, index, uniqueIndex, integer, boolean, primaryKey } from 'drizzle-orm/pg-core';
import { pk, timestamps, createdBy } from './_shared';
import { tasks } from './projects';

export const gitConnections = pgTable('git_connections', {
  id: pk(),
  provider: text('provider').notNull(), // github | gitlab | gitea
  instanceUrl: text('instance_url'),
  credentials: jsonb('credentials').notNull().default({}), // AES-GCM encrypted blob
  webhookSecret: text('webhook_secret').notNull().default(''),
  /** GitHub App installation id – set only for connections created by an app installation. */
  installationId: text('installation_id'),
  /** The org/user login the app is installed on, for display. */
  accountLogin: text('account_login'),
  status: text('status').notNull().default('connected'), // connected | revoked | suspended
  createdBy: createdBy(),
  ...timestamps,
});

export const gitRepositories = pgTable('git_repositories', {
  id: pk(),
  connectionId: text('connection_id').notNull().references(() => gitConnections.id, { onDelete: 'cascade' }),
  externalId: text('external_id').notNull(),
  fullName: text('full_name').notNull(),
  defaultBranch: text('default_branch').notNull().default('main'),
  ...timestamps,
}, (t) => ({
  connIdx: index('git_repositories_conn_idx').on(t.connectionId),
}));

export const gitLinks = pgTable('git_links', {
  id: pk(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  repositoryId: text('repository_id').references(() => gitRepositories.id, { onDelete: 'cascade' }),
  type: text('type').notNull(), // branch | commit | pr | mr
  externalRef: text('external_ref').notNull(),
  title: text('title'),
  url: text('url'),
  state: text('state'), // open | merged | closed
  author: text('author'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  /** One row per ref on a task: two deliveries naming the same ref can land at the same moment. */
  taskRefIdx: uniqueIndex('git_links_task_ref_idx').on(t.taskId, t.type, t.externalRef),
  refIdx: index('git_links_ref_idx').on(t.type, t.externalRef),
}));

/**
 * A pull request as a record of its own (plan 2026-12-24-001, KD1): one row
 * per repository and number, whether or not it names a task. Written only
 * from deliveries with a valid signature (integrations/pull-requests.ts);
 * git_links above stays what a task is known by.
 */
export const gitPullRequests = pgTable('git_pull_requests', {
  id: pk(),
  repositoryId: text('repository_id').notNull().references(() => gitRepositories.id, { onDelete: 'cascade' }),
  number: integer('number').notNull(),
  title: text('title').notNull().default(''),
  /** Built from the connection's host, the repository and the number, never copied from a payload. */
  url: text('url').notNull().default(''),
  state: text('state').notNull().default('open'), // open | merged | closed
  draft: boolean('draft').notNull().default(false),
  headRef: text('head_ref').notNull(),
  /** Bitbucket names commits by a short hash, so commits are compared by prefix (sameCommit). */
  headSha: text('head_sha').notNull(),
  /** Where the head branch lives; null when the fork is gone. */
  headRepo: text('head_repo'),
  isFork: boolean('is_fork').notNull().default(false),
  /** Null when the forge did not say: treated as public wherever it matters. */
  repoPublic: boolean('repo_public'),
  baseRef: text('base_ref'),
  authorLogin: text('author_login'),
  authorId: text('author_id'),
  /** The agent run that pushed the head commit (agent_runs.id, a plain id); null for a person's push. */
  headRunId: text('head_run_id'),
  /** The agent run that opened the pull request, whoever pushed since. */
  openedRunId: text('opened_run_id'),
  /**
   * When the task was told that a person has to decide, the author's rounds
   * being used. Once, until a person sends the author a review by hand.
   */
  decisionAskedAt: timestamp('decision_asked_at', { withTimezone: true }),
  /**
   * When pull_request.opened was first published. A row can exist before the
   * opening arrives (its failed checks, or an edit, came first): the opening
   * is then still news, and a redelivered one is not.
   */
  openedAnnouncedAt: timestamp('opened_announced_at', { withTimezone: true }),
  /** The head commit pull_request.ci_failed was published for: once per commit. */
  ciFailedSha: text('ci_failed_sha'),
  /** The forge's own time of the last change: an older delivery never overwrites a newer one. */
  forgeUpdatedAt: timestamp('forge_updated_at', { withTimezone: true }),
  ...timestamps,
}, (t) => ({
  repoNumberIdx: uniqueIndex('git_pull_requests_repo_number_idx').on(t.repositoryId, t.number),
  repoHeadIdx: index('git_pull_requests_repo_head_idx').on(t.repositoryId, t.headSha),
}));

/**
 * The tasks a pull request's title, description or head branch names, of the
 * projects its repository is bound to. Not git_links: that one is keyed by
 * the number alone, so #42 of two repositories is one row there, and an
 * unsigned delivery can write it.
 */
export const gitPullRequestTasks = pgTable('git_pull_request_tasks', {
  pullRequestId: text('pull_request_id').notNull().references(() => gitPullRequests.id, { onDelete: 'cascade' }),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
}, (t) => ({
  pk: primaryKey({ columns: [t.pullRequestId, t.taskId] }),
  taskIdx: index('git_pull_request_tasks_task_idx').on(t.taskId),
}));

/**
 * Commits whose checks failed. A failure can arrive before ordi knows any
 * pull request with that head; it is announced when one opens or moves to
 * the commit. Rows older than 30 days are pruned by the daily jobs.
 */
export const gitFailedCommits = pgTable('git_failed_commits', {
  repositoryId: text('repository_id').notNull().references(() => gitRepositories.id, { onDelete: 'cascade' }),
  sha: text('sha').notNull(),
  failedAt: timestamp('failed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.repositoryId, t.sha] }),
  failedAtIdx: index('git_failed_commits_failed_at_idx').on(t.failedAt),
}));

/** Idempotency for incoming git webhooks (dedup by delivery id). */
export const gitWebhookDeliveries = pgTable('git_webhook_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  provider: text('provider').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Workspace Slack connection (OAuth v2, Linear-style). Single-row semantics:
 * a reconnect replaces the existing row. The bot token is stored as an AES-GCM
 * encrypted blob in a jsonb column (same at-rest pattern as git credentials) and
 * is NEVER returned in any response.
 */
export const slackConnections = pgTable('slack_connections', {
  id: pk(),
  teamId: text('team_id').notNull(),
  teamName: text('team_name').notNull().default(''),
  botToken: jsonb('bot_token').notNull().default({}), // AES-GCM encrypted blob, never returned
  scope: text('scope').notNull().default(''),
  /** The Slack app's id: links to it, and tells its events from another app's. Null until Slack has told it (a connection made before the assistant). */
  appId: text('app_id'),
  /** When Slack last sent a direct message, and a press of a button, here: what proves the app's own settings. */
  messagesSeenAt: timestamp('messages_seen_at', { withTimezone: true }),
  pressesSeenAt: timestamp('presses_seen_at', { withTimezone: true }),
  createdBy: createdBy(),
  ...timestamps,
});
