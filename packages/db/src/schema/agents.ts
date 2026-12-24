/**
 * AI agent employees (plan 2026-09-05-001). An agent is a `users` row with
 * actor_type = 'agent'; these tables carry what a person does not have: the
 * runtime profile, the workspace's provider credentials, the MCP connector
 * library with per-agent grants, and the runs the platform executes.
 *
 * Secrets (credential secrets, connector headers/env, OAuth tokens) are
 * AES-GCM blobs written by the API and decrypted only inside the gateway or
 * the worker – never returned by a route.
 */
import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, integer, boolean, jsonb, numeric, index, uniqueIndex, primaryKey, check } from 'drizzle-orm/pg-core';
import { pk, timestamps, version, createdBy } from './_shared';
import { users } from './core';
import { tasks, projects } from './projects';

/** Workspace-level provider credentials: the owner connects Claude or Codex once. */
export const agentCredentials = pgTable('agent_credentials', {
  id: pk(),
  provider: text('provider').notNull(), // anthropic | openai
  kind: text('kind').notNull(), // api_key | subscription
  label: text('label').notNull(),
  secret: text('secret').notNull(), // AES-GCM encrypted, never returned
  /** Custom OpenAI-compatible base URL (Codex) – null means native provider. */
  baseUrl: text('base_url'),
  /** primary | fallback | null – at most one of each per workspace. */
  slot: text('slot'),
  status: text('status').notNull().default('active'), // active | expired | revoked
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
  lastVerifyError: text('last_verify_error'),
  connectedBy: text('connected_by'),
  connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  ...timestamps,
  version: version(),
}, (t) => ({
  slotIdx: uniqueIndex('agent_credentials_slot_idx').on(t.slot).where(sql`slot is not null and status = 'active'`),
}));

/** 1:1 with an agent user. Without a row the user is never dispatched. */
export const agentProfiles = pgTable('agent_profiles', {
  userId: text('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  runtime: text('runtime').notNull().default('claude_code'), // claude_code | codex
  model: text('model'),
  instructions: text('instructions').notNull().default(''),
  completionCategory: text('completion_category').notNull().default('in_review'),
  assignPolicy: text('assign_policy').notNull().default('project_members'),
  maxRunMinutes: integer('max_run_minutes').notNull().default(30),
  maxTurns: integer('max_turns').notNull().default(200),
  maxBudgetUsd: numeric('max_budget_usd', { precision: 10, scale: 2 }),
  concurrency: integer('concurrency').notNull().default(1),
  /** Overrides of the workspace primary/fallback credentials. */
  credentialId: text('credential_id').references(() => agentCredentials.id, { onDelete: 'set null' }),
  fallbackCredentialId: text('fallback_credential_id').references(() => agentCredentials.id, { onDelete: 'set null' }),
  enabled: boolean('enabled').notNull().default(true),
  /**
   * "Ask before irreversible actions" (plan 2026-11-28-001, KD5, R9): the
   * agent's run tokens carry the confirm policy `irreversible`, so a
   * destructive tool call waits for a person's approval.
   */
  confirmIrreversible: boolean('confirm_irreversible').notNull().default(true),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
});

/**
 * An agent that runs outside ordi – Claude Code, Codex or anything else on
 * someone's machine or server – and connects over MCP with a token of its
 * own. 1:1 with an agent user that has no agent_profiles row, so ordi never
 * dispatches it. The owner is the person behind it: who it acts for, and who
 * its questions go to when it names no one.
 */
export const externalAgents = pgTable('external_agents', {
  userId: text('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  ownerUserId: text('owner_user_id').notNull().references(() => users.id),
  /**
   * 'team' – a shared bot an admin sets up: its own memberships, assignable.
   * 'personal' – one person's own agent: works their tasks with their reach
   * (bounded per request), never assigned, one per person, gone with them.
   */
  kind: text('kind').notNull().default('team'),
  /**
   * A personal agent's permissions, as its owner chose them on its card.
   * Null: the default set (PERSONAL_AGENT_PERMISSIONS), which a token's scope
   * still narrows. Either way every request intersects them with the owner's
   * current permissions, so the agent never holds what its owner does not.
   * Unused for a team bot, whose role decides.
   */
  permissions: jsonb('permissions').$type<string[]>(),
  /**
   * A personal agent asks its owner before an irreversible action: a
   * destructive MCP call is stored as a proposal for the owner to approve,
   * and its tokens work only through ordi's MCP server. Read on every
   * request, so switching it applies to every connected client at once. Off
   * by default, as it was before the switch existed. Unused for a team bot.
   */
  confirmIrreversible: boolean('confirm_irreversible').notNull().default(false),
  createdBy: createdBy(),
  ...timestamps,
}, (t) => ({
  onePersonalPerOwner: uniqueIndex('external_agents_one_personal_idx').on(t.ownerUserId).where(sql`${t.kind} = 'personal'`),
}));

/** Workspace MCP connector library entry (from the catalogue or by URL). */
export const mcpConnectors = pgTable('mcp_connectors', {
  id: pk(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  source: text('source').notNull(), // library | custom
  libraryKey: text('library_key'),
  transport: text('transport').notNull(), // http | sse | stdio
  url: text('url'),
  command: text('command'),
  args: jsonb('args').notNull().default([]),
  authMode: text('auth_mode').notNull().default('none'), // none | bearer | headers | oauth
  /** AES-GCM encrypted JSON { headers?: {}, env?: {} }. */
  secrets: text('secrets'),
  status: text('status').notNull().default('active'), // active | needs_auth | disabled
  /** Cached tools/list: [{ name, description }]. */
  tools: jsonb('tools').notNull().default([]),
  lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
});

/** OAuth 2.1 client state for a connector ordi authorized itself (R38). */
export const mcpConnectorOauth = pgTable('mcp_connector_oauth', {
  connectorId: text('connector_id').primaryKey().references(() => mcpConnectors.id, { onDelete: 'cascade' }),
  resourceMetadataUrl: text('resource_metadata_url'),
  authorizationServer: text('authorization_server'),
  /** AES-GCM encrypted JSON of the registered client (client_id, client_secret, ...). */
  clientInfo: text('client_info'),
  /** AES-GCM encrypted JSON of the token set (access_token, refresh_token, scope, ...). */
  tokens: text('tokens'),
  accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }),
  /** In-flight authorization: state + encrypted PKCE verifier, cleared on callback. */
  pendingState: text('pending_state'),
  pendingVerifier: text('pending_verifier'),
  pendingStartedAt: timestamp('pending_started_at', { withTimezone: true }),
  authorizedBy: text('authorized_by'),
  authorizedAt: timestamp('authorized_at', { withTimezone: true }),
  ...timestamps,
});

/** Which connectors an agent may use (the built-in `ordi` server is implicit). */
export const agentConnectors = pgTable('agent_connectors', {
  agentUserId: text('agent_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  connectorId: text('connector_id').notNull().references(() => mcpConnectors.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.agentUserId, t.connectorId] }),
}));

/**
 * One execution of an agent. A run belongs to one subject (plan
 * 2026-11-28-001, R10, KTD1): a task (the agent works in the task's
 * repository), a conversation with the assistant, an automation, or a pull
 * request it reviews (plan 2026-12-24-001). A conversation and an automation
 * have no repository and no project; the check constraint holds exactly the
 * subject's own id.
 */
export const agentRuns = pgTable('agent_runs', {
  id: pk(),
  agentUserId: text('agent_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  subject: text('subject').notNull().default('task'), // task | conversation | automation | pull_request
  taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
  /** The task's project, or the project that reviews the pull request; null for the other two. */
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  /**
   * The conversation (assistant_conversations) or the automation the run
   * belongs to. Plain ids: a conversation is archived, never deleted, and an
   * assistant turn's run goes with its person (agent_user_id).
   */
  conversationId: text('conversation_id'),
  automationId: text('automation_id'),
  /**
   * The pull request (git_pull_requests) and the review
   * (pull_request_reviews) the run is for: a review's own run, or a task run
   * that fixes what one found (trigger `review`). Plain ids: the run and its
   * cost outlive a repository that is disconnected.
   */
  pullRequestId: text('pull_request_id'),
  reviewId: text('review_id'),
  /**
   * The failed build (pull_request_builds) the run explains, or was sent to
   * fix (trigger `ci`). A plain id, as above.
   */
  buildId: text('build_id'),
  /**
   * A follow-up on the agent's own pull request (trigger `review` or `ci`,
   * plan 2026-12-24-001, KD6): which of the pull request's rounds it took,
   * and null when a person sent it, which takes none, or when the round was
   * given back because the run ended before the agent started.
   */
  round: integer('round'),
  /**
   * The one commit a follow-up may start on: what the review or the failed
   * build was about, still the head and the agent's own. Null when a person
   * sent it: it starts on the head there is then.
   */
  startSha: text('start_sha'),
  /**
   * A person's comment that would have started the agent, had this follow-up
   * not taken its place: answered after it.
   */
  waitingCommentId: text('waiting_comment_id'),
  /**
   * Who sent the follow-up, null for ordi itself. Not requested_by, which
   * lends a run the person's access to project secrets: a follow-up is told
   * what a model made of other people's text, so it carries nobody's.
   */
  sentBy: text('sent_by'),
  /**
   * The event (events.id) an automation's run was started by (trigger =
   * 'event'): the brief tells it. Runs of one automation's events may go side
   * by side, one per event; the hourly cap bounds them.
   */
  eventId: text('event_id'),
  trigger: text('trigger').notNull(), // assigned | comment | retry | manual | review | ci | message | schedule | event
  status: text('status').notNull().default('queued'),
  runtime: text('runtime').notNull(),
  credentialId: text('credential_id'),
  /** Runtime session to resume for follow-ups. */
  sessionId: text('session_id'),
  parentRunId: text('parent_run_id'),
  /**
   * The run whose write queued this one: it assigned the task or wrote the
   * comment. Null when a person did, whatever run came before. A plain id. It
   * says whether anybody asked for this run, or an automation started it.
   */
  originRunId: text('origin_run_id'),
  /** Who caused the run: the assigner or commenter. */
  requestedBy: text('requested_by'),
  commentId: text('comment_id'),
  prompt: text('prompt').notNull().default(''),
  workerId: text('worker_id'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  /** The per-run api_tokens row, revoked at finish. */
  tokenId: text('token_id'),
  branch: text('branch'),
  /**
   * The commit the run last pushed, reported by the worker just before the
   * push: the forge's delivery for it is matched to the run by this.
   */
  headSha: text('head_sha'),
  prUrl: text('pr_url'),
  summary: text('summary'),
  /** An automation's run that checked, matched nothing and changed nothing: kept out of the Inbox under `when_found`. */
  nothingToReport: boolean('nothing_to_report').notNull().default(false),
  /**
   * Set for a dry run of an automation (plan 2026-12-24-003, R24): the
   * automation as it was tried, saved or not (AutomationDryRunSpec). Such a
   * run changes nothing. Its automation_id is an id of its own that names no
   * automation, so it is in no automation's history, limits or Inbox.
   */
  dryRun: jsonb('dry_run'),
  error: text('error'),
  /** { inputTokens, outputTokens, costUsd, turns, durationMs } as reported by the runtime. */
  usage: jsonb('usage').notNull().default({}),
  /**
   * A review's: the most it may cost, all its attempts together – the
   * project's limit when it was admitted. The month reserves this much for it
   * whatever the settings say later.
   */
  maxBudgetUsd: numeric('max_budget_usd', { precision: 10, scale: 2 }),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  ...timestamps,
  version: version(),
}, (t) => ({
  /** One active run per task and agent (R13): two agents on one task each get theirs. */
  taskActiveIdx: uniqueIndex('agent_runs_task_agent_active_idx').on(t.taskId, t.agentUserId)
    .where(sql`status in ('queued', 'claimed', 'running', 'waiting_quota')`),
  statusIdx: index('agent_runs_status_idx').on(t.status, t.nextAttemptAt),
  agentIdx: index('agent_runs_agent_idx').on(t.agentUserId, t.createdAt),
  taskIdx: index('agent_runs_task_idx').on(t.taskId, t.createdAt),
  /** At most one active turn per conversation (R11): the next message waits for it. */
  conversationActiveIdx: uniqueIndex('agent_runs_conversation_active_idx').on(t.conversationId)
    .where(sql`conversation_id is not null and status in ('queued', 'claimed', 'running', 'waiting_quota')`),
  /**
   * One active run per automation started by its schedule or Run now: a slot
   * that comes round while one runs does not start a second. A run for an
   * event is that event's alone, and is not held up by the one before.
   */
  automationActiveIdx: uniqueIndex('agent_runs_automation_active_idx').on(t.automationId)
    .where(sql`automation_id is not null and event_id is null and status in ('queued', 'claimed', 'running', 'waiting_quota')`),
  /** The dry runs a person started, newest first. */
  dryRunIdx: index('agent_runs_dry_run_idx').on(t.requestedBy, t.createdAt).where(sql`dry_run is not null`),
  headShaIdx: index('agent_runs_head_sha_idx').on(t.headSha).where(sql`head_sha is not null`),
  automationIdx: index('agent_runs_automation_idx').on(t.automationId, t.createdAt).where(sql`automation_id is not null`),
  /** One active run per review: its second pass starts when the first has ended. */
  reviewActiveIdx: uniqueIndex('agent_runs_review_active_idx').on(t.reviewId)
    .where(sql`review_id is not null and status in ('queued', 'claimed', 'running', 'waiting_quota')`),
  /** One active run per failed build. */
  buildActiveIdx: uniqueIndex('agent_runs_build_active_idx').on(t.buildId)
    .where(sql`build_id is not null and status in ('queued', 'claimed', 'running', 'waiting_quota')`),
  pullRequestIdx: index('agent_runs_pull_request_idx').on(t.pullRequestId, t.createdAt).where(sql`pull_request_id is not null`),
  /** A round is taken once; the pull request's row orders those who want one (KD6). */
  roundIdx: uniqueIndex('agent_runs_pull_request_round_idx').on(t.pullRequestId, t.round).where(sql`round is not null`),
  followUpCheck: check('agent_runs_follow_up_check', sql`
    ${t.trigger} not in ('review', 'ci') or (${t.subject} = 'task' and ${t.pullRequestId} is not null and ${t.requestedBy} is null)`),
  /** A project's review spend this month. */
  reviewCostIdx: index('agent_runs_review_cost_idx').on(t.projectId, t.createdAt).where(sql`subject = 'pull_request'`),
  subjectCheck: check('agent_runs_subject_check', sql`
    (${t.subject} = 'task' and ${t.taskId} is not null and ${t.projectId} is not null and ${t.conversationId} is null and ${t.automationId} is null)
    or (${t.subject} = 'conversation' and ${t.conversationId} is not null and ${t.taskId} is null and ${t.automationId} is null)
    or (${t.subject} = 'automation' and ${t.automationId} is not null and ${t.taskId} is null and ${t.conversationId} is null)
    or (${t.subject} = 'pull_request' and ${t.pullRequestId} is not null and ${t.projectId} is not null and ${t.taskId} is null and ${t.conversationId} is null and ${t.automationId} is null)`),
}));

/** Live log of a run: SDK messages, connector calls and lifecycle changes. */
export const agentRunEvents = pgTable('agent_run_events', {
  id: pk(),
  runId: text('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  type: text('type').notNull(), // status | init | assistant | tool_use | tool_result | connector_call | result | error | log
  payload: jsonb('payload').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runSeqIdx: uniqueIndex('agent_run_events_run_seq_idx').on(t.runId, t.seq),
}));

/**
 * What a dry run would have done (plan 2026-12-24-003, R24): each call to a
 * tool that is not a read, recorded instead of run. The arguments are the
 * validated ones, cleaned of the run's secret values, with long texts cut.
 */
export const agentDryRunCalls = pgTable('agent_dry_run_calls', {
  id: pk(),
  runId: text('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  tool: text('tool').notNull(),
  /** The connector whose tool it is (its slug); null for an ordi tool. */
  connector: text('connector'),
  arguments: jsonb('arguments').notNull().default({}),
  /** always | maybe | never: whether a real run's call would wait for a person's approval. */
  approval: text('approval').notNull().default('never'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runSeqIdx: uniqueIndex('agent_dry_run_calls_run_seq_idx').on(t.runId, t.seq),
}));

/** Heartbeat of each agent worker process, so Settings can show it online. */
export const agentWorkers = pgTable('agent_workers', {
  id: text('id').primaryKey(), // host:pid
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  concurrency: integer('concurrency').notNull().default(1),
  running: integer('running').notNull().default(0),
  runtimeAvailable: boolean('runtime_available').notNull().default(false),
  // The ordi version the worker runs, a string like "1.33.0" - not the
  // optimistic-locking counter, so it must not be called `version`: the
  // bump trigger in triggers.sql attaches to every column of that name and
  // `'1.33.0' + 1` made every heartbeat after the first fail.
  appVersion: text('app_version').notNull().default(''),
});

/**
 * A destructive tool call an agent made under the confirm policy
 * `irreversible`, stored instead of run (plan 2026-11-28-001, R1-R8). It
 * waits on one person; approving runs the stored call as the approver, with
 * the approver's rights, and a proposal nobody decides expires.
 *
 * The arguments are the validated ones, cleaned of the run's secret values.
 * No summary text is stored: it is resolved for each reader from the
 * records the arguments name, so a name the reader cannot open never
 * reaches them.
 */
export const agentProposals = pgTable('agent_proposals', {
  id: pk(),
  /** The run that proposed it; null when the run is gone or the token had none. */
  runId: text('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
  agentUserId: text('agent_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /**
   * The run's subject: task | conversation | automation; personal_agent for a
   * person's own agent, which has no run; null otherwise without a run.
   */
  subject: text('subject'),
  taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id'),
  automationId: text('automation_id'),
  tool: text('tool').notNull(),
  arguments: jsonb('arguments').notNull().default({}),
  /**
   * The record the call was found to change when it was proposed, where the
   * arguments do not name it by id (upsert_task names a task by its key):
   * what the card shows, and what approval holds the call to.
   */
  targetId: text('target_id'),
  status: text('status').notNull().default('pending'), // AGENT_PROPOSAL_STATUSES
  waitingOn: text('waiting_on').references(() => users.id, { onDelete: 'set null' }),
  decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  /** The messenger it was decided in ("telegram"); null for the app. */
  decidedIn: text('decided_in'),
  declineReason: text('decline_reason'),
  /** What the call returned when it ran, as the tool's text. */
  result: text('result'),
  error: text('error'),
  /**
   * When the approved call's outcome was recorded. An approved row without
   * one is a call whose approver's process went away mid-way; the hourly
   * sweep marks it failed, outcome unknown.
   */
  executedAt: timestamp('executed_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ...timestamps,
}, (t) => ({
  waitingIdx: index('agent_proposals_waiting_idx').on(t.waitingOn, t.createdAt).where(sql`status = 'pending'`),
  taskIdx: index('agent_proposals_task_idx').on(t.taskId, t.createdAt).where(sql`task_id is not null`),
  pendingExpiryIdx: index('agent_proposals_pending_expiry_idx').on(t.expiresAt).where(sql`status = 'pending'`),
  unfinishedIdx: index('agent_proposals_unfinished_idx').on(t.decidedAt).where(sql`status = 'approved' and executed_at is null`),
}));
