/** Cross-cutting enums & constants shared by API, web and MCP. */

export const COMPANY_STATUSES = ['lead', 'active', 'paused', 'archived'] as const;
export type CompanyStatus = (typeof COMPANY_STATUSES)[number];

/** How a project type generates revenue: invoiced to a client, none (pure cost), or direct (product/ledger income). */
export const REVENUE_SOURCES = ['client_billing', 'none', 'direct'] as const;
export type RevenueSource = (typeof REVENUE_SOURCES)[number];

export const PROJECT_STATUSES = ['active', 'paused', 'completed', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const VISIBILITY = ['workspace', 'private'] as const;
export type Visibility = (typeof VISIBILITY)[number];

export const PROJECT_MEMBER_ROLES = ['admin', 'member', 'viewer'] as const;
export type ProjectMemberRole = (typeof PROJECT_MEMBER_ROLES)[number];

export const SPACE_MEMBER_ROLES = ['editor', 'viewer'] as const;
export type SpaceMemberRole = (typeof SPACE_MEMBER_ROLES)[number];

export const TASK_STATUS_CATEGORIES = ['backlog', 'todo', 'in_progress', 'done', 'canceled'] as const;
export type TaskStatusCategory = (typeof TASK_STATUS_CATEGORIES)[number];

export const TASK_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_RELATION_TYPES = ['blocks', 'relates', 'duplicates'] as const;
export type TaskRelationType = (typeof TASK_RELATION_TYPES)[number];

/**
 * Which vocabulary a label belongs to. Tasks and projects hold separate ones:
 * "Bug" describes a task, "retainer" a project, and neither belongs in the
 * other's picker.
 */
export const LABEL_SCOPES = ['task', 'project', 'lead'] as const;
export type LabelScope = (typeof LABEL_SCOPES)[number];

export const CYCLE_STATUSES = ['upcoming', 'active', 'completed'] as const;
export type CycleStatus = (typeof CYCLE_STATUSES)[number];

export const ESTIMATE_UNITS = ['hours', 'points'] as const;
export type EstimateUnit = (typeof ESTIMATE_UNITS)[number];

export const INTAKE_STATUSES = ['pending', 'accepted', 'declined'] as const;
export type IntakeStatus = (typeof INTAKE_STATUSES)[number];

/** A change order is a quote for an extra to a running project. */
export const QUOTE_KINDS = ['quote', 'change_order'] as const;
export type QuoteKind = (typeof QUOTE_KINDS)[number];

export const QUOTE_STATUSES = ['draft', 'sent', 'viewed', 'accepted', 'declined', 'expired'] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export const INVOICE_STATUSES = ['draft', 'sent', 'viewed', 'partially_paid', 'paid', 'canceled'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const PAYMENT_METHODS = ['bank', 'card', 'cash', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const RECURRING_FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

export const DISCOUNT_TYPES = ['none', 'percent', 'fixed'] as const;
export type DiscountType = (typeof DISCOUNT_TYPES)[number];

export const DOC_LANGUAGES = ['uk', 'en'] as const;
export type DocLanguage = (typeof DOC_LANGUAGES)[number];

export const CUSTOM_FIELD_TYPES = [
  'text', 'number', 'date', 'select', 'multiselect', 'checkbox', 'url', 'user',
] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export const CUSTOM_FIELD_ENTITIES = [
  'companies', 'contacts', 'leads', 'deals', 'projects', 'tasks', 'invoices', 'quotes', 'employees', 'applicants',
] as const;
export type CustomFieldEntity = (typeof CUSTOM_FIELD_ENTITIES)[number];

export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contractor'] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

export const EMPLOYEE_STATUSES = ['active', 'on_leave', 'terminated'] as const;
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number];

export const LEAVE_REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'canceled'] as const;
export type LeaveRequestStatus = (typeof LEAVE_REQUEST_STATUSES)[number];

export const JOB_OPENING_STATUSES = ['draft', 'open', 'on_hold', 'closed'] as const;
export type JobOpeningStatus = (typeof JOB_OPENING_STATUSES)[number];

export const COMP_TYPES = ['monthly', 'hourly', 'contractor'] as const;
export type CompType = (typeof COMP_TYPES)[number];

export const GIT_PROVIDERS = ['github', 'gitlab', 'gitea'] as const;
export type GitProvider = (typeof GIT_PROVIDERS)[number];

export const GIT_LINK_TYPES = ['branch', 'commit', 'pr', 'mr'] as const;
export type GitLinkType = (typeof GIT_LINK_TYPES)[number];

export const ACTOR_TYPES = ['user', 'agent', 'system', 'integration'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

/** AI agent employees (plan 2026-09-05-001). */
export const AGENT_RUNTIMES = ['claude_code', 'codex'] as const;
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];
/** Runtimes with a working adapter; the rest are shown as coming soon. */
export const EXECUTABLE_AGENT_RUNTIMES = ['claude_code', 'codex'] as const satisfies readonly AgentRuntime[];

export const AGENT_CREDENTIAL_PROVIDERS = ['anthropic', 'openai'] as const;
export type AgentCredentialProvider = (typeof AGENT_CREDENTIAL_PROVIDERS)[number];
export const AGENT_CREDENTIAL_KINDS = ['api_key', 'subscription'] as const;
export type AgentCredentialKind = (typeof AGENT_CREDENTIAL_KINDS)[number];
export const AGENT_CREDENTIAL_STATUSES = ['active', 'expired', 'revoked'] as const;
export type AgentCredentialStatus = (typeof AGENT_CREDENTIAL_STATUSES)[number];
/** Workspace slots: at most one primary and one fallback credential. */
export const AGENT_CREDENTIAL_SLOTS = ['primary', 'fallback'] as const;
export type AgentCredentialSlot = (typeof AGENT_CREDENTIAL_SLOTS)[number];

/** Who may assign a task to an agent (and so spend its plan). */
export const AGENT_ASSIGN_POLICIES = ['project_members', 'project_admins', 'agents_managers'] as const;
export type AgentAssignPolicy = (typeof AGENT_ASSIGN_POLICIES)[number];

export const AGENT_RUN_STATUSES = [
  'queued', 'claimed', 'running', 'waiting_quota', 'needs_input', 'succeeded', 'failed', 'cancelled',
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];
/** Statuses that hold the per-task "one active run" slot. */
export const AGENT_RUN_ACTIVE_STATUSES = ['queued', 'claimed', 'running', 'waiting_quota'] as const satisfies readonly AgentRunStatus[];
/** Of a task's runs. `review` and `ci`: back to the author of a pull request, with what a review or a failed build found. */
export const AGENT_RUN_TRIGGERS = ['assigned', 'comment', 'retry', 'manual', 'review', 'ci'] as const;
export type AgentRunTrigger = (typeof AGENT_RUN_TRIGGERS)[number];

/**
 * What an API token is for (plan 2026-11-28-001, KTD4): a person's own or a
 * connected client's (`personal`, every token made before the column), an
 * agent run's, the assistant's or an automation's, or the five-minute token
 * an approved proposal runs with.
 */
export const API_TOKEN_PURPOSES = ['personal', 'run', 'assistant', 'automation', 'approval', 'suggestion'] as const;
export type ApiTokenPurpose = (typeof API_TOKEN_PURPOSES)[number];
/**
 * `irreversible`: the MCP endpoint stores a call to a destructive tool as a
 * proposal for a person to approve instead of running it (R2). `none`: every
 * call runs, as before.
 */
export const CONFIRM_POLICIES = ['none', 'irreversible'] as const;
export type ConfirmPolicyName = (typeof CONFIRM_POLICIES)[number];
export const AGENT_PROPOSAL_STATUSES = ['pending', 'approved', 'declined', 'expired', 'failed'] as const;
export type AgentProposalStatus = (typeof AGENT_PROPOSAL_STATUSES)[number];
/** A proposal nobody decided expires after this many days (R6). */
export const AGENT_PROPOSAL_TTL_DAYS = 7;

export const MCP_CONNECTOR_SOURCES = ['library', 'custom'] as const;
export type McpConnectorSource = (typeof MCP_CONNECTOR_SOURCES)[number];
export const MCP_CONNECTOR_TRANSPORTS = ['http', 'sse', 'stdio'] as const;
export type McpConnectorTransport = (typeof MCP_CONNECTOR_TRANSPORTS)[number];
export const MCP_CONNECTOR_AUTH_MODES = ['none', 'bearer', 'headers', 'oauth'] as const;
export type McpConnectorAuthMode = (typeof MCP_CONNECTOR_AUTH_MODES)[number];
export const MCP_CONNECTOR_STATUSES = ['active', 'needs_auth', 'disabled'] as const;
export type McpConnectorStatus = (typeof MCP_CONNECTOR_STATUSES)[number];

export const DASHBOARD_WIDGET_TYPES = ['bar', 'line', 'pie', 'number', 'table'] as const;
export type DashboardWidgetType = (typeof DASHBOARD_WIDGET_TYPES)[number];

/** Status transition matrices (validated in services). */
export const INVOICE_TRANSITIONS: Record<InvoiceStatus, InvoiceStatus[]> = {
  draft: ['sent', 'canceled'],
  sent: ['viewed', 'partially_paid', 'paid', 'canceled'],
  viewed: ['partially_paid', 'paid', 'canceled'],
  partially_paid: ['paid', 'canceled'],
  paid: [],
  canceled: [],
};

export const QUOTE_TRANSITIONS: Record<QuoteStatus, QuoteStatus[]> = {
  draft: ['sent'],
  sent: ['viewed', 'accepted', 'declined', 'expired'],
  viewed: ['accepted', 'declined', 'expired'],
  accepted: [],
  declined: [],
  expired: [],
};

export const LEAVE_TRANSITIONS: Record<LeaveRequestStatus, LeaveRequestStatus[]> = {
  pending: ['approved', 'rejected', 'canceled'],
  approved: ['canceled'],
  rejected: [],
  canceled: [],
};

/** What a KB page shows: an editable rich-text article, or an uploaded PDF viewed inline. */
export const KB_PAGE_TYPES = ['article', 'pdf'] as const;
export type KbPageType = (typeof KB_PAGE_TYPES)[number];

export const MAX_SUBTASK_DEPTH = 5;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const SOFT_LOCK_TTL_SECONDS = 120;
/** Longest filename accepted anywhere (the usual filesystem limit). */
export const MAX_FILENAME_LENGTH = 255;
export const BLOCKED_FILE_EXTENSIONS = ['exe', 'bat', 'cmd', 'sh', 'msi', 'com', 'scr', 'js', 'jar', 'app'];

/** Bidi controls: they make a name read differently from what it is (`gpj.exe` shown as `exe.jpg`). */
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** Invisible characters dropped before reading the extension (U+200D also joins emoji, so it is not refused). */
const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;

/**
 * The extension a file really ends up with: NFKC-normalised, invisible
 * characters dropped and trailing dots and spaces cut, because Windows strips
 * those on save – `run.exe.` lands on disk as `run.exe`.
 */
export function fileExtension(filename: string): string {
  const name = filename.normalize('NFKC').replace(ZERO_WIDTH, '');
  // A loop, not /[.\s]+$/: that regex backtracks quadratically on ". . . x".
  let end = name.length;
  while (end > 0 && (name[end - 1] === '.' || /\s/u.test(name[end - 1]!))) end -= 1;
  const dot = name.lastIndexOf('.', end - 1);
  return dot >= 0 ? name.slice(dot + 1, end).toLowerCase() : '';
}

/**
 * One check for every way a file gets a name: upload, rename, mail intake,
 * MCP. A name past MAX_FILENAME_LENGTH counts as blocked, so nothing
 * downstream ever works on an unbounded string.
 */
export function isBlockedFilename(filename: string): boolean {
  if (filename.length > MAX_FILENAME_LENGTH) return true;
  return BIDI_CONTROLS.test(filename) || BLOCKED_FILE_EXTENSIONS.includes(fileExtension(filename));
}

/** Workspace feature modules (PRD §14.7). Missing key or true = enabled. */
export const MODULE_KEYS = ['crm', 'kb', 'time', 'finance', 'people', 'resourcing', 'dashboards', 'content'] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];

/** Solo mode switches these off: they only make sense with other people. Inviting someone brings them back. */
export const TEAM_MODULES = ['people', 'resourcing'] as const satisfies readonly ModuleKey[];
/** A workspace set up for one person also starts without these; they are switched on in Settings → Modules. */
export const SOLO_START_WITHOUT = ['content', 'dashboards'] as const satisfies readonly ModuleKey[];

/**
 * How a person wants dates written. 'auto' follows their language; the rest are
 * explicit patterns so a Ukrainian speaker can still read ISO, and an English
 * speaker can still read day-first.
 */
export const DATE_FORMATS = ['auto', 'dd.MM.yyyy', 'dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd', 'd MMM yyyy'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

/**
 * How a person wants a time of day written: 'auto' follows their language
 * (12-hour in English, 24-hour in Ukrainian); the others pin the clock.
 */
export const TIME_FORMATS = ['auto', '24h', '12h'] as const;
export type TimeFormat = (typeof TIME_FORMATS)[number];
