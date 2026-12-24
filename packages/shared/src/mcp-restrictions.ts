/**
 * What a messenger turn's catalog leaves out (plan 2026-12-24-006, KD7,
 * KTD8). The token it calls with has no permission for these either; they are
 * not listed at all because a destructive one would otherwise store a
 * proposal that later runs with the approver's whole role.
 */
import type { McpToolName } from './mcp-tools';

/** Never in reach from a messenger, whatever the settings: a project's secrets. */
export const MCP_SECRET_TOOLS = ['list_project_secrets', 'check_project_secret'] as const satisfies readonly McpToolName[];

/**
 * Never either, amounts shown or not: they answer with what a person's hours
 * cost, which is their pay (finance.read_costs, PRD §11.10).
 */
export const MCP_PAY_TOOLS = ['get_labor_cost', 'get_project_profitability'] as const satisfies readonly McpToolName[];

/**
 * The tools that are about money: the Finance section of the catalog and a
 * project's hourly rates (apps/api/src/test/finance-run-log.test.ts holds the
 * list to the catalog), and a client's page, whose preview is mostly invoices.
 * Not in the catalog while amounts are off.
 */
export const MCP_FINANCE_TOOLS = [
  'get_project_rates', 'set_project_rate', 'get_client_portal',
  'list_overdue_invoices', 'get_receivables_aging', 'get_finance_summary', 'get_money_by_month', 'list_unbilled_time',
  'get_project_profitability', 'get_labor_cost', 'preview_invoice_from_time', 'create_invoice_from_time', 'create_invoice_from_project',
  'send_invoice', 'mark_invoice_sent', 'preview_invoice_reminder', 'send_invoice_reminder', 'record_payment',
  'list_quotes', 'get_quote', 'create_quote', 'list_invoices', 'get_invoice', 'get_invoice_options', 'create_invoice', 'update_invoice',
  'duplicate_invoice', 'cancel_invoice', 'delete_invoice', 'create_credit_note', 'delete_credit_note', 'update_payment', 'delete_payment',
  'update_quote', 'send_quote', 'mark_quote_sent', 'mark_quote_accepted', 'convert_quote_to_invoice', 'delete_quote', 'create_change_order', 'get_document_numbering', 'set_document_numbering',
  'list_expenses', 'list_expense_categories', 'create_expense_category', 'create_expense', 'update_expense', 'delete_expense',
  'list_projects_without_rate', 'set_person_rate', 'apply_rate_to_unbilled_time',
  'list_recurring_invoices', 'create_recurring_invoice', 'update_recurring_invoice', 'delete_recurring_invoice',
  'list_reminder_rules', 'preview_payment_reminder', 'set_reminder_rule', 'delete_reminder_rule',
] as const satisfies readonly McpToolName[];

/**
 * Never either, reads included: a run's report is free text a model wrote with
 * its person's whole access, and the amounts and private data in it cannot be
 * told apart from the rest. A person sees to their automations in ordi.
 */
export const MCP_AUTOMATION_TOOLS = [
  'list_automations', 'get_automation', 'get_automation_run', 'get_automation_options', 'list_automation_events',
  'create_automation', 'update_automation', 'delete_automation', 'run_automation',
  'try_automation', 'get_automation_trial', 'stop_automation_trial',
] as const satisfies readonly McpToolName[];

/** Tools whose texts ordi writes itself, amounts included: "Acme · 12 000 EUR · won yesterday". */
export const MCP_COMPOSED_TEXT_TOOLS = [
  'list_suggestions', 'get_suggestion', 'edit_suggestion', 'accept_suggestion', 'snooze_suggestion', 'dismiss_suggestion', 'reopen_suggestion',
] as const satisfies readonly McpToolName[];

/** Who is away and when, and what became of the request. Not why, nor what kind of leave it is. */
const LEAVE_FIELDS = ['id', 'employeeId', 'employee_id', 'employeeName', 'employeeUserId', 'name', 'first_name', 'last_name', 'fromDate', 'from_date', 'toDate', 'to_date', 'halfDay', 'half_day', 'days', 'status', 'approverId', 'decidedAt', 'createdAt', 'requestedAt'];

/**
 * The tools that read people's records, and the fields of their results a
 * messenger is given, at any depth. A list of what stays: a field added to
 * the HR pages later is private here until it is put on it. Out are the
 * reason and the kind of a leave, the comment on its decision, birthdays, work
 * anniversaries, probation and leaving dates, and a candidate's contacts and
 * letter (apps/api/src/test/finance-run-log.test.ts holds the list to the
 * People section of the catalog).
 */
export const MCP_PEOPLE_FIELDS = {
  list_pending_leave: ['data', ...LEAVE_FIELDS],
  request_leave: LEAVE_FIELDS,
  approve_leave: LEAVE_FIELDS,
  get_team_availability: ['data', 'id', 'userId', 'projectId', 'hoursPerWeek', 'fromDate', 'toDate'],
  get_recruitment_pipeline: [
    'today', 'headcount', 'active', 'onLeave', 'newHires', 'exits', 'pendingLeave', 'awayThisWeek', 'upcomingAbsences', ...LEAVE_FIELDS,
    'recruiting', 'openRoles', 'title', 'positionsCount', 'activeCandidates', 'stages', 'stageId', 'count', 'openJobOpenings', 'pipeline', 'stage_id', 'stage_name',
  ],
  create_job_opening: ['id'],
  move_applicant: ['id', 'name', 'jobOpeningId', 'stageId'],
} as const satisfies Partial<Record<McpToolName, readonly string[]>>;

/** Added to a result private fields were taken out of. */
export const PRIVATE_HIDDEN_NOTE = 'ordi took people\'s private data out of this result (such as the reason or the kind of a leave, or a birthday): it is never shown in messengers. Asked for it, say so and that it is to be looked up in ordi.';

/** Added to a result something was taken out of, so the model does not report "no amount set". */
export const AMOUNTS_HIDDEN_NOTE = 'ordi took the amounts of money out of this result: they are not shown in messengers. Say so and link to the record in ordi instead of guessing a figure.';

/** The permissions a messenger turn never has (KD7): secrets, pay, people's private data, and who may do what. */
const NEVER: ReadonlySet<string> = new Set([
  'people.read_sensitive', 'people.read_compensation', 'people.read_documents', 'finance.read_costs', 'settings.manage', 'users.manage', 'roles.manage',
]);

/** The scopes of a messenger turn's token: the role's, less what a messenger may not have. */
export function messengerScopes(role: Iterable<string>, opts: { amounts: boolean }): string[] {
  return [...role].filter((p) => !NEVER.has(p) && !p.startsWith('secrets.') && (opts.amounts || !p.startsWith('finance.')));
}
