import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, integer, boolean, jsonb, index, uniqueIndex, primaryKey } from 'drizzle-orm/pg-core';
import type { NotificationType } from '@ordi/shared';
import { pk, timestamps, createdBy, version, deletedAt } from './_shared';

export const roles = pgTable('roles', {
  id: pk(),
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  isSystem: boolean('is_system').notNull().default(false),
  ...timestamps,
});

export const rolePermissions = pgTable('role_permissions', {
  roleId: text('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  permission: text('permission').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.roleId, t.permission] }),
}));

export const users = pgTable('users', {
  id: pk(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash'),
  roleId: text('role_id').notNull().references(() => roles.id),
  avatar: text('avatar'),
  timezone: text('timezone').notNull().default('UTC'),
  locale: text('locale').notNull().default('en'),
  /** How dates are written for this person: 'auto' follows the language. */
  dateFormat: text('date_format').notNull().default('auto'),
  /** How times of day are written: 'auto' follows the language, or '24h' / '12h'. */
  timeFormat: text('time_format').notNull().default('auto'),
  isActive: boolean('is_active').notNull().default(true),
  actorType: text('actor_type').notNull().default('user'), // user | agent
  totpSecret: text('totp_secret'),
  totpEnabled: boolean('totp_enabled').notNull().default(false),
  failedLogins: integer('failed_logins').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  emailNotificationPrefs: jsonb('email_notification_prefs').notNull().default({}),
  /** What they changed about suggestions: { enabled?, dailyLimit?, fromHour?, toHour?, off?: kinds } (domains/suggestions/settings.ts). */
  suggestionSettings: jsonb('suggestion_settings').notNull().default({}),
  ...timestamps,
  version: version(),
}, (t) => ({
  emailIdx: index('users_email_idx').on(t.email),
}));

export const sessions = pgTable('sessions', {
  id: pk(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  /**
   * Which client signed in: 'desktop' (the Tauri app) or 'web'. Null when
   * unknown: sessions made before it was recorded, or a sign-in that did not
   * say. Read only by the usage statistics.
   */
  client: text('client'),
  ...timestamps,
});

/**
 * Pending "sign in through the browser" handshakes from the desktop app.
 *
 * The desktop client keeps a secret verifier and sends only its hash, so a
 * different local app that hijacks the ordi:// deep link still cannot exchange
 * the code for a session (PKCE).
 */
/**
 * OAuth clients registered dynamically (RFC 7591) by MCP clients – Claude,
 * Cursor and friends. Public clients only: no secret is stored, PKCE carries
 * the proof instead.
 */
export const oauthClients = pgTable('oauth_clients', {
  id: pk(),
  name: text('name').notNull().default(''),
  /** Exact-match redirect URIs; loopback URIs may vary the port (RFC 8252). */
  redirectUris: jsonb('redirect_uris').notNull().default([]),
  ...timestamps,
});

/** Single-use authorization codes; PKCE S256 only, ten-minute lifetime. */
export const oauthAuthCodes = pgTable('oauth_auth_codes', {
  id: pk(),
  code: text('code').notNull().unique(),
  clientId: text('client_id').notNull().references(() => oauthClients.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /**
   * Set when the person approved the client to work as their own agent: the
   * exchange issues the token for this agent instead of for user_id. Null =
   * as the person themselves.
   */
  agentUserId: text('agent_user_id').references(() => users.id, { onDelete: 'cascade' }),
  /** base64url(sha256(verifier)) as sent by the client. */
  codeChallenge: text('code_challenge').notNull(),
  /** The exact redirect the code was issued for; the exchange must repeat it. */
  redirectUri: text('redirect_uri').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const desktopAuthRequests = pgTable('desktop_auth_requests', {
  id: pk(),
  /** Ties the browser page back to the desktop window that opened it. */
  state: text('state').notNull().unique(),
  /** sha256 of the verifier the desktop app kept to itself. */
  codeChallenge: text('code_challenge').notNull(),
  /** What the desktop calls itself, shown on the approval screen. */
  deviceLabel: text('device_label').notNull().default(''),
  /** Set once a signed-in user approves; the session is created on exchange. */
  userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
  /** One-time code handed to the browser, redeemed by the desktop app. */
  code: text('code').unique(),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ...timestamps,
}, (t) => ({
  expiresIdx: index('desktop_auth_expires_idx').on(t.expiresAt),
}));

/**
 * Password reset grants – "forgot password" from the sign-in screen, and the
 * link an admin with users.manage hands to someone who lost theirs.
 *
 * Only the sha256 of the token is stored: the raw value lives in the emailed
 * link alone, so a database dump cannot be replayed into someone's account.
 */
export const passwordResets = pgTable('password_resets', {
  id: pk(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  /** 'self' when the user asked, 'admin' when someone reset it for them. */
  requestedBy: text('requested_by').notNull().default('self'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  ...timestamps,
}, (t) => ({
  userIdx: index('password_resets_user_idx').on(t.userId),
}));

export const invites = pgTable('invites', {
  id: pk(),
  email: text('email').notNull(),
  name: text('name').notNull(),
  roleId: text('role_id').notNull().references(() => roles.id),
  token: text('token').notNull().unique(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdBy: createdBy(),
  ...timestamps,
});

export const apiTokens = pgTable('api_tokens', {
  id: pk(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  hash: text('hash').notNull(),
  prefix: text('prefix').notNull(),
  scopes: jsonb('scopes').notNull().default([]),
  readOnly: boolean('read_only').notNull().default(false),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  /** Past this moment the token is refused, as if revoked. Null = no expiry. */
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  /**
   * The OAuth client the token was issued to through the consent page; null
   * for any other token (made by hand, by the My agent card, for a team bot
   * or an agent run). Only these are revoked by the scheduled clean-up when
   * never used or long idle.
   */
  oauthClientId: text('oauth_client_id').references(() => oauthClients.id, { onDelete: 'set null' }),
  /**
   * Made by hand for an MCP client that cannot sign in through the browser
   * (Profile → Connections → "No browser?"): it acts as the person, is named
   * after the client and is listed with their connections, not with the
   * tokens for scripts. False for every other token.
   */
  forClient: boolean('for_client').notNull().default(false),
  /**
   * What the token is for (API_TOKEN_PURPOSES): `personal` for a person's
   * own and a connected client's, `run` for an agent run's, `approval` for
   * the five-minute token an approved proposal runs with, `suggestion` for
   * an accepted suggestion's.
   */
  purpose: text('purpose').notNull().default('personal'),
  /**
   * The agent run the token was minted for (agent_runs.id), or null. The
   * events a request with it writes carry it as their origin (R41), and
   * start no automation (R44).
   */
  runId: text('run_id'),
  /**
   * `irreversible`: the MCP endpoint stores a call to a destructive tool as a
   * proposal for a person to approve instead of running it. `none`: every
   * call runs (plan 2026-11-28-001, R2).
   */
  confirmPolicy: text('confirm_policy').notNull().default('none'),
  /**
   * A dry run's token (plan 2026-12-24-003, R24): the MCP endpoint records
   * every call that is not a read, and the API refuses the token on every
   * request that could change something (core/auth.ts).
   */
  dryRun: boolean('dry_run').notNull().default(false),
  /**
   * Set on the token of a turn held in a messenger (plan 2026-12-24-006,
   * KTD8): `messenger` lists no secrets tools, `messenger_no_amounts` no
   * finance tools either, and takes the amounts out of the others' results.
   */
  restriction: text('restriction'),
  ...timestamps,
}, (t) => ({
  hashIdx: uniqueIndex('api_tokens_hash_idx').on(t.hash),
  /** The clean-up's candidates: live tokens issued through OAuth, and nothing else. */
  oauthLiveIdx: index('api_tokens_oauth_live_idx').on(t.lastUsedAt, t.createdAt)
    .where(sql`oauth_client_id is not null and revoked_at is null`),
}));

/**
 * Field groups (PRD §5.5 extension): a named access boundary over custom
 * fields. Role access is granted per group in the RBAC editor; dynamic
 * principals ('self' on employees) cover the record's own person. Fields
 * without a group keep the entity's default visibility.
 */
export const customFieldGroups = pgTable('custom_field_groups', {
  id: pk(),
  entityType: text('entity_type').notNull(),
  name: text('name').notNull(),
  icon: text('icon'),
  position: integer('position').notNull().default(0),
  ...timestamps,
}, (t) => ({
  entityIdx: index('cfg_entity_idx').on(t.entityType),
}));

export const customFieldGroupGrants = pgTable('custom_field_group_grants', {
  groupId: text('group_id').notNull().references(() => customFieldGroups.id, { onDelete: 'cascade' }),
  /** 'role:<roleId>' or a dynamic principal such as 'self' (the record's own person). */
  principal: text('principal').notNull(),
  level: text('level').notNull(), // read | write
}, (t) => ({
  pk: primaryKey({ columns: [t.groupId, t.principal] }),
}));

export const customFieldDefinitions = pgTable('custom_field_definitions', {
  id: pk(),
  entityType: text('entity_type').notNull(),
  /** null = workspace-wide; set = the field exists only on this project's records (tasks). No FK – core cannot import the projects schema. */
  projectId: text('project_id'),
  key: text('key').notNull(),
  label: text('label').notNull(),
  type: text('type').notNull(),
  icon: text('icon'),
  groupId: text('group_id').references(() => customFieldGroups.id, { onDelete: 'set null' }),
  options: jsonb('options').notNull().default([]),
  required: boolean('required').notNull().default(false),
  position: integer('position').notNull().default(0),
  showInList: boolean('show_in_list').notNull().default(false),
  isSortable: boolean('is_sortable').notNull().default(false),
  indexed: boolean('indexed').notNull().default(false),
  deprecated: boolean('deprecated').notNull().default(false),
  ...timestamps,
}, (t) => ({
  // Global keys are unique per entity; project keys per (entity, project).
  entityKeyIdx: uniqueIndex('cfd_entity_key_idx').on(t.entityType, t.key).where(sql`project_id is null`),
  projectKeyIdx: uniqueIndex('cfd_project_key_idx').on(t.entityType, t.key, t.projectId).where(sql`project_id is not null`),
  projectIdx: index('cfd_project_idx').on(t.projectId),
}));

export const activityLog = pgTable('activity_log', {
  id: pk(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  actorId: text('actor_id'),
  actorType: text('actor_type').notNull().default('user'),
  action: text('action').notNull(),
  diff: jsonb('diff').notNull().default({}),
  sensitivity: text('sensitivity').notNull().default('normal'),
  /** The client the actor worked through, when its token names one: "ordi assistant" (plan 2026-11-28-001, R19). */
  via: text('via'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  entityIdx: index('activity_entity_idx').on(t.entityType, t.entityId),
  actorIdx: index('activity_actor_idx').on(t.actorId),
  createdIdx: index('activity_created_idx').on(t.createdAt),
}));

export const notifications = pgTable('notifications', {
  id: pk(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: text('type').$type<NotificationType>().notNull(),
  dedupeKey: text('dedupe_key'),
  entityRef: text('entity_ref'),
  payload: jsonb('payload').notNull().default({}),
  readAt: timestamp('read_at', { withTimezone: true }),
  emailedAt: timestamp('emailed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  userIdx: index('notifications_user_idx').on(t.userId, t.readAt),
  dedupeIdx: uniqueIndex('notifications_dedupe_idx').on(t.dedupeKey),
}));

/** Durable SMTP work; event consumers enqueue and return without doing network I/O. */
export const emailDeliveries = pgTable('email_deliveries', {
  id: pk(),
  idempotencyKey: text('idempotency_key').notNull(),
  to: text('to').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  html: text('html'),
  // The mail sender to deliver through (Settings → Email); null means the
  // system sender. An id that no longer exists falls back the same way.
  senderId: text('sender_id'),
  status: text('status').notNull().default('pending'), // pending | sending | sent | dead | canceled
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  lastError: text('last_error'),
  // A payment reminder: the invoice it is about, and what it says of it ({ owed, currency, dueDate }).
  // Checked before each attempt: a letter that is no longer true is canceled, last_error holding why.
  invoiceId: text('invoice_id'),
  stated: jsonb('stated').$type<{ owed: number; currency: string; dueDate: string }>(),
  ...timestamps,
}, (t) => ({
  invoiceIdx: index('email_deliveries_invoice_idx').on(t.invoiceId),
  idempotencyIdx: uniqueIndex('email_deliveries_idempotency_idx').on(t.idempotencyKey),
  dueIdx: index('email_deliveries_due_idx').on(t.status, t.nextAttemptAt),
}));

/** Outbox (PRD §3.3): events written in the same tx as data. */
export const events = pgTable('events', {
  id: pk(),
  type: text('type').notNull(),
  aggregateType: text('aggregate_type').notNull(),
  aggregateId: text('aggregate_id').notNull(),
  payload: jsonb('payload').notNull().default({}),
  actorId: text('actor_id'),
  actorType: text('actor_type').notNull().default('system'),
  /** The agent run whose request wrote it (api_tokens.run_id), or null (R41): such an event starts no automation. */
  originRunId: text('origin_run_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
}, (t) => ({
  unpublishedIdx: index('events_unpublished_idx').on(t.publishedAt, t.occurredAt),
  aggregateIdx: index('events_aggregate_idx').on(t.aggregateType, t.aggregateId),
}));

/** Dedup of at-least-once delivery (PRD §3.3). */
export const processedEvents = pgTable('processed_events', {
  consumer: text('consumer').notNull(),
  eventId: text('event_id').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.consumer, t.eventId] }),
}));

/** Dead-letter queue for exhausted retries (PRD §3.3). */
export const deadLetterEvents = pgTable('dead_letter_events', {
  id: pk(),
  consumer: text('consumer').notNull(),
  eventId: text('event_id').notNull(),
  error: text('error').notNull(),
  attempts: integer('attempts').notNull().default(0),
  payload: jsonb('payload').notNull().default({}),
  replayedAt: timestamp('replayed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const attachments = pgTable('attachments', {
  id: pk(),
  entityType: text('entity_type'),
  entityId: text('entity_id'),
  fileKey: text('file_key').notNull(),
  filename: text('filename').notNull(),
  size: integer('size').notNull(),
  mime: text('mime').notNull(),
  createdBy: createdBy(),
  ...timestamps,
}, (t) => ({
  entityIdx: index('attachments_entity_idx').on(t.entityType, t.entityId),
}));

export const savedViews = pgTable('saved_views', {
  id: pk(),
  userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
  projectId: text('project_id'),
  entityType: text('entity_type').notNull(),
  name: text('name').notNull(),
  filters: jsonb('filters').notNull().default({}),
  sort: jsonb('sort').notNull().default({}),
  layout: text('layout').notNull().default('list'),
  isShared: boolean('is_shared').notNull().default(false),
  createdBy: createdBy(),
  ...timestamps,
});

export const webhookSubscriptions = pgTable('webhook_subscriptions', {
  id: pk(),
  url: text('url').notNull(),
  secret: text('secret').notNull(),
  eventTypes: jsonb('event_types').notNull().default([]),
  active: boolean('active').notNull().default(true),
  createdBy: createdBy(),
  ...timestamps,
});

export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: pk(),
  subscriptionId: text('subscription_id').notNull().references(() => webhookSubscriptions.id, { onDelete: 'cascade' }),
  eventId: text('event_id').notNull(),
  attempt: integer('attempt').notNull().default(0),
  status: text('status').notNull().default('pending'), // pending/delivered/failed/dead
  responseCode: integer('response_code'),
  responseBody: text('response_body'),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const dashboards = pgTable('dashboards', {
  id: pk(),
  ownerId: text('owner_id').references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  visibility: text('visibility').notNull().default('private'),
  ...timestamps,
  version: version(),
});

export const dashboardWidgets = pgTable('dashboard_widgets', {
  id: pk(),
  dashboardId: text('dashboard_id').notNull().references(() => dashboards.id, { onDelete: 'cascade' }),
  widgetType: text('widget_type').notNull(),
  source: text('source').notNull(),
  config: jsonb('config').notNull().default({}),
  layout: jsonb('layout').notNull().default({ x: 0, y: 0, w: 4, h: 3 }),
  ...timestamps,
});

/** Single-row workspace settings (PRD §14.7). */
export const workspaceSettings = pgTable('workspace_settings', {
  id: text('id').primaryKey().default('workspace'),
  name: text('name').notNull().default('ordi'),
  logo: text('logo'),
  legalDetails: jsonb('legal_details').notNull().default({}),
  workingDays: jsonb('working_days').notNull().default([1, 2, 3, 4, 5]),
  defaultCurrency: text('default_currency').notNull().default('USD'),
  defaultBillable: boolean('default_billable').notNull().default(true),
  defaultEstimateUnit: text('default_estimate_unit').notNull().default('hours'),
  sensitiveAuditRetentionMonths: integer('sensitive_audit_retention_months').notNull().default(24),
  /** Enabled workspace modules: { moduleKey: boolean }. Missing/true = enabled. */
  modules: jsonb('modules').notNull().default({}),
  /**
   * Set while the workspace is presented for one person (core/solo.ts); null
   * for a team. `modulesOff` names the modules this switched off, so inviting
   * a second person brings back exactly those.
   */
  soloMode: jsonb('solo_mode').$type<{ modulesOff: string[] }>(),
  /** Third-party integration config, e.g. { slackWebhookUrl }. Secrets masked in GET. */
  integrations: jsonb('integrations').notNull().default({}),
  /** Invoice branding: { accentColor?, footerNote?, paymentDetails?, showLogo? }. */
  invoiceSettings: jsonb('invoice_settings').notNull().default({}),
  /** IANA zone schedules are read in unless they name their own (automations, plan 2026-11-28-001 R30). */
  timezone: text('timezone').notNull().default('Europe/Kyiv'),
  /**
   * A random id for this installation, made once by the database and never
   * derived from the domain or the workspace name: the anonymous usage
   * statistics (docs/telemetry.md) count installs by it.
   */
  instanceId: text('instance_id').notNull().default(sql`gen_random_uuid()::text`),
  /** Send the daily anonymous usage statistics (docs/telemetry.md). ORDI_TELEMETRY=off overrides it. */
  telemetryEnabled: boolean('telemetry_enabled').notNull().default(true),
  /**
   * How far, in percentage points, a rubric's actual share of a brand's
   * publications may stray from its target before the rubric balance marks
   * it drifting (content plan 2026-11-30-001, R17).
   */
  contentRubricDriftPp: integer('content_rubric_drift_pp').notNull().default(10),
  /**
   * The local hour, in `timezone`, each person's digest of tomorrow's
   * publications goes out (content plan 2026-11-30-001, R23).
   */
  contentDigestHour: integer('content_digest_hour').notNull().default(17),
  /** Suggestions in the workspace: { enabled?, off?: kinds } (domains/suggestions/settings.ts). */
  suggestionSettings: jsonb('suggestion_settings').notNull().default({}),
  ...timestamps,
});
