import { sql } from 'drizzle-orm';
import { pgTable, text, boolean, integer, numeric, jsonb, index, uniqueIndex, primaryKey, timestamp } from 'drizzle-orm/pg-core';
import { pk, timestamps, createdBy, version, deletedAt, customFields, position } from './_shared';
import { users } from './core';
import { companies, leads } from './crm';

export const projectTypes = pgTable('project_types', {
  id: pk(),
  name: text('name').notNull(),
  icon: text('icon').notNull().default('folder'),
  color: text('color').notNull().default('#6b7280'),
  /** Projects of this type must be linked to a client company. */
  requiresClient: boolean('requires_client').notNull().default(false),
  /** client_billing | none | direct – drives invoice eligibility & profitability revenue. */
  revenueSource: text('revenue_source').notNull().default('client_billing'),
  /** Preselected in the new-project dialog. */
  isDefault: boolean('is_default').notNull().default(false),
  position: integer('position').notNull().default(0),
  ...timestamps,
});

export const projectTemplates = pgTable('project_templates', {
  id: pk(),
  name: text('name').notNull(),
  definition: jsonb('definition').notNull().default({}),
  createdBy: createdBy(),
  ...timestamps,
});

export const projects = pgTable('projects', {
  id: pk(),
  companyId: text('company_id').references(() => companies.id),
  name: text('name').notNull(),
  /** Unique among live projects only (projects_key_live_idx): a deleted project gives its key back. */
  key: text('key').notNull(),
  projectTypeId: text('project_type_id').notNull().references(() => projectTypes.id),
  templateSourceId: text('template_source_id'),
  status: text('status').notNull().default('active'),
  visibility: text('visibility').notNull().default('workspace'),
  leadId: text('lead_id').references(() => users.id),
  startDate: text('start_date'),
  targetDate: text('target_date'),
  description: text('description'),
  /** One-line summary shown on the project overview (Linear-style). */
  summary: text('summary').notNull().default(''),
  /** Same enum as tasks: none | low | medium | high | urgent. */
  priority: text('priority').notNull().default('none'),
  settings: jsonb('settings').notNull().default({ estimateUnit: 'hours' }),
  customFields: customFields(),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  typeIdx: index('projects_type_idx').on(t.projectTypeId),
  statusIdx: index('projects_status_idx').on(t.status),
  companyIdx: index('projects_company_idx').on(t.companyId),
  keyLiveIdx: uniqueIndex('projects_key_live_idx').on(t.key).where(sql`deleted_at is null`),
}));

export const projectMembers = pgTable('project_members', {
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: text('role').notNull().default('member'), // admin | member | viewer
  canWriteTasks: boolean('can_write_tasks').notNull().default(true),
  ...timestamps,
}, (t) => ({
  pk: primaryKey({ columns: [t.projectId, t.userId] }),
  userIdx: index('project_members_user_idx').on(t.userId),
}));

/**
 * Projects a person keeps at hand in the left menu, in their own order. A pin
 * outlives losing access to its project: it is left out while the project is
 * closed to them (listProjects) and is back with the access.
 */
export const projectPins = pgTable('project_pins', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  position: integer('position').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.projectId] }),
}));

/** Project milestones (Linear-style overview checklist). */
export const milestones = pgTable('milestones', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  targetDate: text('target_date'),
  done: boolean('done').notNull().default(false),
  position: integer('position').notNull().default(0),
  ...timestamps,
}, (t) => ({
  projectIdx: index('milestones_project_idx').on(t.projectId),
}));

/** Project status updates (health reports posted by members). */
export const projectUpdates = pgTable('project_updates', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  body: jsonb('body').notNull().default({}),
  health: text('health').notNull().default('on_track'), // on_track | at_risk | off_track
  createdBy: createdBy(),
  ...timestamps,
}, (t) => ({
  projectIdx: index('project_updates_project_idx').on(t.projectId),
}));

export const taskStatuses = pgTable('task_statuses', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  category: text('category').notNull(), // backlog/todo/in_progress/done/canceled
  color: text('color').notNull().default('#6b7280'),
  position: integer('position').notNull().default(0),
  isDefault: boolean('is_default').notNull().default(false),
  ...timestamps,
}, (t) => ({
  projectIdx: index('task_statuses_project_idx').on(t.projectId),
}));

export const taskTypes = pgTable('task_types', {
  id: pk(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  icon: text('icon').notNull().default('circle'),
  color: text('color').notNull().default('#6b7280'),
  position: integer('position').notNull().default(0),
  ...timestamps,
});

/**
 * Labels for tasks and for projects live in one table but in two separate
 * vocabularies: `scope` says which. Tasks are labelled "Bug"/"Frontend",
 * projects "retainer"/"internal" – one shared pool put "Bug" on projects, which
 * is what this column exists to prevent.
 */
export const labels = pgTable('labels', {
  id: pk(),
  name: text('name').notNull(),
  color: text('color').notNull().default('#6b7280'),
  scope: text('scope').notNull().default('task'),
  ...timestamps,
}, (t) => ({
  scopeIdx: index('labels_scope_idx').on(t.scope),
}));

/** Labels attached to a project (scope `project` – tasks use `task_labels`). */
export const projectLabels = pgTable('project_labels', {
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  labelId: text('label_id').notNull().references(() => labels.id, { onDelete: 'cascade' }),
}, (t) => ({
  pk: primaryKey({ columns: [t.projectId, t.labelId] }),
}));

export const cycles = pgTable('cycles', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  startDate: text('start_date').notNull(),
  endDate: text('end_date').notNull(),
  status: text('status').notNull().default('upcoming'),
  goal: text('goal'),
  ...timestamps,
  version: version(),
}, (t) => ({
  projectIdx: index('cycles_project_idx').on(t.projectId),
}));

export const cycleSnapshots = pgTable('cycle_snapshots', {
  id: pk(),
  cycleId: text('cycle_id').notNull().references(() => cycles.id, { onDelete: 'cascade' }),
  date: text('date').notNull(),
  openCount: integer('open_count').notNull().default(0),
  openEstimate: numeric('open_estimate').notNull().default('0'),
}, (t) => ({
  cycleDateIdx: uniqueIndex('cycle_snapshots_cycle_date_idx').on(t.cycleId, t.date),
}));

export const tasks = pgTable('tasks', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  number: integer('number').notNull(),
  title: text('title').notNull(),
  description: jsonb('description'),
  statusId: text('status_id').notNull().references(() => taskStatuses.id),
  typeId: text('type_id').references(() => taskTypes.id),
  priority: text('priority').notNull().default('none'),
  parentId: text('parent_id'),
  // Which milestone this task delivers. Clearing the milestone frees its tasks
  // rather than deleting work, hence `set null`.
  milestoneId: text('milestone_id').references(() => milestones.id, { onDelete: 'set null' }),
  dueDate: text('due_date'),
  startDate: text('start_date'),
  estimate: numeric('estimate'),
  cycleId: text('cycle_id').references(() => cycles.id),
  position: position(),
  redirectToTaskId: text('redirect_to_task_id'),
  customFields: customFields(),
  createdBy: createdBy(),
  /**
   * Who set the task – the person (or agent) to ask what it is for. Starts as
   * the creator and can be changed, unlike created_by, which only records who
   * wrote the row (an intake form, an import, someone filing it for a colleague).
   */
  reporterId: text('reporter_id'),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  projectNumberIdx: uniqueIndex('tasks_project_number_idx').on(t.projectId, t.number),
  reporterIdx: index('tasks_reporter_idx').on(t.reporterId),
  statusIdx: index('tasks_status_idx').on(t.statusId),
  cycleIdx: index('tasks_cycle_idx').on(t.cycleId),
  parentIdx: index('tasks_parent_idx').on(t.parentId),
  milestoneIdx: index('tasks_milestone_idx').on(t.milestoneId),
}));

export const taskAssignees = pgTable('task_assignees', {
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, (t) => ({
  pk: primaryKey({ columns: [t.taskId, t.userId] }),
  userIdx: index('task_assignees_user_idx').on(t.userId),
}));

export const taskLabels = pgTable('task_labels', {
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  labelId: text('label_id').notNull().references(() => labels.id, { onDelete: 'cascade' }),
}, (t) => ({
  pk: primaryKey({ columns: [t.taskId, t.labelId] }),
}));

/**
 * Labels attached to a lead (scope `lead`). Lives here with the other label
 * join tables because this module already imports from crm – the reverse
 * import would be circular.
 */
export const leadLabels = pgTable('lead_labels', {
  leadId: text('lead_id').notNull().references(() => leads.id, { onDelete: 'cascade' }),
  labelId: text('label_id').notNull().references(() => labels.id, { onDelete: 'cascade' }),
}, (t) => ({
  pk: primaryKey({ columns: [t.leadId, t.labelId] }),
}));

export const taskRelations = pgTable('task_relations', {
  id: pk(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  relatedTaskId: text('related_task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  type: text('type').notNull(), // blocks | relates | duplicates
  ...timestamps,
}, (t) => ({
  taskIdx: index('task_relations_task_idx').on(t.taskId),
}));

export const taskLinks = pgTable('task_links', {
  id: pk(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  url: text('url').notNull(),
  title: text('title').notNull(),
  ...timestamps,
});

export const comments = pgTable('comments', {
  id: pk(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  authorId: text('author_id').references(() => users.id),
  /** The client an agent wrote through ("Codex", "Claude Code"), shown next to its name. */
  via: text('via'),
  body: jsonb('body').notNull().default({}),
  reactions: jsonb('reactions').notNull().default({}),
  editedAt: timestamp('edited_at', { withTimezone: true }),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  taskIdx: index('comments_task_idx').on(t.taskId),
}));

/**
 * A question put to one person on a task – "waiting on" – without touching
 * the task's status: the work stays where it is on the board while someone
 * answers. One row per question, kept after it closes, so an agent can ask
 * what was answered since it last looked (list_answered). A task has at most
 * one open question (task_questions_one_open_idx).
 *
 * status: open | answered | withdrawn. An answer is the addressee's first
 * comment after the question, or an explicit "mark answered" (no comment).
 */
export const taskQuestions = pgTable('task_questions', {
  id: pk(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  /** The person it waits on: always a human user, never an agent. */
  addresseeId: text('addressee_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** Who asked: a person or an agent (a personal agent asks under its own id). */
  askedBy: text('asked_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
  question: text('question').notNull(),
  status: text('status').notNull().default('open'),
  askedAt: timestamp('asked_at', { withTimezone: true }).notNull().defaultNow(),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
  /** The comment that answered it; null when it was marked answered by hand. */
  answerCommentId: text('answer_comment_id').references(() => comments.id, { onDelete: 'set null' }),
  answeredBy: text('answered_by').references(() => users.id, { onDelete: 'set null' }),
  withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
  withdrawnBy: text('withdrawn_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
}, (t) => ({
  oneOpenIdx: uniqueIndex('task_questions_one_open_idx').on(t.taskId).where(sql`status = 'open'`),
  addresseeIdx: index('task_questions_addressee_idx').on(t.addresseeId, t.status),
  askerIdx: index('task_questions_asker_idx').on(t.askedBy, t.answeredAt),
}));

export const taskDrafts = pgTable('task_drafts', {
  id: pk(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  payload: jsonb('payload').notNull().default({}),
  ...timestamps,
});

export const taskTemplates = pgTable('task_templates', {
  id: pk(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  definition: jsonb('definition').notNull().default({}),
  ...timestamps,
});

export const recurringTasks = pgTable('recurring_tasks', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  templateId: text('template_id').notNull().references(() => taskTemplates.id, { onDelete: 'cascade' }),
  frequency: text('frequency').notNull(),
  cron: text('cron'),
  nextRun: text('next_run').notNull(),
  active: boolean('active').notNull().default(true),
  ...timestamps,
});

export const intakeItems = pgTable('intake_items', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  source: text('source').notNull().default('form'), // form | email
  requesterName: text('requester_name'),
  requesterEmail: text('requester_email'),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  attachments: jsonb('attachments').notNull().default([]),
  /** Answers to the form's custom fields: [{ key, label, type, value }] (calc/intake). */
  answers: jsonb('answers').notNull().default([]),
  /** HMAC of the submitter's IP – public form submissions are rate-limited on it. */
  submitterKey: text('submitter_key'),
  status: text('status').notNull().default('pending'),
  declineReason: text('decline_reason'),
  createdTaskId: text('created_task_id').references(() => tasks.id),
  ...timestamps,
}, (t) => ({
  projectIdx: index('intake_project_idx').on(t.projectId, t.status),
  submitterIdx: index('intake_submitter_idx').on(t.submitterKey, t.createdAt),
}));

export const intakeSettings = pgTable('intake_settings', {
  projectId: text('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  formToken: text('form_token').notNull().unique(),
  formEnabled: boolean('form_enabled').notNull().default(false),
  /** Fields, texts and look of the public form (calc/intake); null = the default form. */
  formConfig: jsonb('form_config'),
  mailbox: jsonb('mailbox'),
  ...timestamps,
});

export const projectRepositories = pgTable('project_repositories', {
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  repositoryId: text('repository_id').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.projectId, t.repositoryId] }),
}));

export const gitAutomationRules = pgTable('git_automation_rules', {
  id: pk(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  trigger: text('trigger').notNull(),
  targetStatusId: text('target_status_id').notNull().references(() => taskStatuses.id, { onDelete: 'cascade' }),
  ...timestamps,
});
