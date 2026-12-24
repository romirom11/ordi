/**
 * What each MCP tool is, for the people and clients deciding whether to let
 * it run: a human title and whether it only reads, writes, or can destroy.
 *
 * The MCP server turns this into tool annotations (packages/mcp/src/annotations.ts)
 * and Settings → MCP lists the tools from it, so both stay in step with the
 * catalog. A test fails when a tool is registered without an entry here or an
 * entry outlives its tool.
 *
 * kind:
 * - read – changes nothing.
 * - write – creates records or edits fields; the next call can set them back.
 * - destructive – deletes something, replaces a whole text body, sends
 *   something out of ordi that cannot be called back, or issues a document
 *   that cannot go back to draft.
 *
 * A destructive tool is also what waits for a person's approval when the
 * token carries the confirm policy `irreversible` (an agent run with "Ask
 * before irreversible actions"): the call is stored as a proposal instead of
 * running (packages/mcp/src/proposals.ts, plan 2026-11-28-001 R2). openWorld
 * alone does not make a call wait: upload_attachment fetching a public url
 * changes nothing that cannot be removed again.
 *
 * idempotent: calling it twice with the same arguments leaves the same state
 * as calling it once. openWorld: it reaches past this ordi workspace (sends
 * email, fetches a url).
 *
 * core: listed even on a connection that loads tools on demand
 * (`?tools=on-demand`, see packages/mcp/src/on-demand.ts) – the tools an agent
 * needs on almost every task, so it reaches the rest through tool_search and
 * tool_call only when a task asks for them. The set here is provisional: the
 * final list is decided by the eval comparison of both modes (R55 in the AI
 * assistant plan), not here.
 *
 * runCore: loaded up front in an agent run as well, beside the core tools,
 * because the agent brief names it (apps/api/src/domains/agents/prompt.ts).
 * An agent run connects with `?preload=run`, and its connection lists the
 * core and runCore tools with `_meta["anthropic/alwaysLoad"]: true`
 * (packages/mcp/src/annotations.ts), so Claude Code has their schemas from
 * the first turn and finds every other tool with its tool search (ORD-65).
 * Other connections carry no such hint: a person's Claude Code defers every
 * ordi tool until it is needed.
 */
export type McpToolKind = 'read' | 'write' | 'destructive';

export interface McpToolMeta {
  title: string;
  kind: McpToolKind;
  idempotent?: true;
  openWorld?: true;
  core?: true;
  runCore?: true;
}

/**
 * The connection option for tools on demand: the query parameter on the MCP
 * URL and its one value. Without it a connection lists every tool.
 */
export const MCP_TOOLS_PARAM = 'tools';
export const MCP_TOOLS_ON_DEMAND = 'on-demand';

/**
 * The connection option an agent run's MCP URL carries: `?preload=run` lists
 * the run's core tools (mcpRunCoreTools) as always loaded. It only adds a
 * loading hint, so any client may ask for it.
 */
export const MCP_PRELOAD_PARAM = 'preload';
export const MCP_PRELOAD_RUN = 'run';

export const MCP_TOOLS = {
  // ── Search and workspace ──
  search: { title: 'Search the workspace', kind: 'read', core: true },
  list_users: { title: 'List workspace users', kind: 'read', runCore: true },
  list_custom_fields: { title: 'List custom fields', kind: 'read' },
  create_custom_field: { title: 'Create a custom field', kind: 'write' },
  update_custom_field: { title: 'Edit a custom field', kind: 'write', idempotent: true },

  // ── Projects ──
  list_projects: { title: 'List projects', kind: 'read', core: true },
  get_project_schema: { title: 'Get a project\'s statuses, types and fields', kind: 'read' },
  get_project_status: { title: 'Get a project\'s status', kind: 'read' },
  get_project_draft: { title: 'Get what a won deal\'s project starts from', kind: 'read' },
  create_project: { title: 'Create a project', kind: 'write' },
  update_project: { title: 'Edit a project', kind: 'destructive', idempotent: true },
  pin_project: { title: 'Pin a project in the left menu', kind: 'write', idempotent: true },
  get_project_rates: { title: 'Get a project\'s hourly rates', kind: 'read' },
  set_project_rate: { title: 'Set a project\'s hourly rate', kind: 'write', idempotent: true },
  get_project_budget: { title: 'Get a project\'s budget and its forecast', kind: 'read' },
  set_project_budget: { title: 'Set a project\'s budget', kind: 'write', idempotent: true },
  remove_project_budget: { title: 'Remove a project\'s budget', kind: 'destructive' },
  create_workflow_status: { title: 'Add a task status', kind: 'write' },
  update_workflow_status: { title: 'Edit a task status', kind: 'write', idempotent: true },
  delete_workflow_status: { title: 'Delete a task status', kind: 'destructive' },
  create_milestone: { title: 'Create a milestone', kind: 'write' },
  update_milestone: { title: 'Edit a milestone', kind: 'write', idempotent: true },
  create_cycle: { title: 'Start a cycle', kind: 'write' },
  complete_cycle: { title: 'Complete a cycle', kind: 'write' },
  get_cycle_progress: { title: 'Get cycle progress', kind: 'read' },
  list_project_resources: { title: 'List project resources', kind: 'read' },
  add_project_resource: { title: 'Add a project resource', kind: 'write' },
  update_project_link: { title: 'Edit a project link', kind: 'write', idempotent: true },
  remove_project_resource: { title: 'Remove a project resource', kind: 'destructive' },
  list_project_secrets: { title: 'List project secrets', kind: 'read', runCore: true },
  check_project_secret: { title: 'Check a project secret', kind: 'read', core: true },

  // ── Tasks ──
  list_tasks: { title: 'List tasks', kind: 'read', core: true },
  list_my_tasks: { title: 'List my tasks', kind: 'read', core: true },
  get_task: { title: 'Get a task', kind: 'read', core: true },
  create_task: { title: 'Create a task', kind: 'write' },
  update_task: { title: 'Rewrite a task', kind: 'destructive', idempotent: true },
  upsert_task: { title: 'Create or update a task by key', kind: 'write', idempotent: true },
  update_task_status: { title: 'Change a task\'s status', kind: 'write', idempotent: true, core: true },
  assign_task: { title: 'Set a task\'s assignees', kind: 'write', idempotent: true },
  add_task_link: { title: 'Add a link to a task', kind: 'write', idempotent: true, core: true },
  comment_on_task: { title: 'Comment on a task', kind: 'write', core: true },
  ask_for_input: { title: 'Ask a person for input on a task', kind: 'write', core: true },
  list_answered: { title: 'List answers to my questions', kind: 'read' },
  log_time: { title: 'Log time', kind: 'write' },
  upload_attachment: { title: 'Upload a file', kind: 'write', openWorld: true, core: true },
  rename_attachment: { title: 'Rename a file', kind: 'write', idempotent: true },

  // ── Scope and client requests (plan 2026-12-24-005) ──
  get_client_note: { title: 'Get the note a client reads about a project', kind: 'read' },
  set_client_note: { title: 'Write the note a client reads about a project', kind: 'write', idempotent: true },
  get_scope: { title: 'Get what was agreed with the client', kind: 'read' },
  set_scope: { title: 'Write what was agreed with the client', kind: 'write', idempotent: true },
  list_client_requests: { title: 'List a client\'s requests', kind: 'read' },
  create_client_request: { title: 'Record a client\'s request', kind: 'write' },
  get_scope_check: { title: 'Get what a request is compared by', kind: 'read' },
  set_request_verdict: { title: 'Decide about a client\'s request', kind: 'write', idempotent: true },

  // ── Pull requests and their reviews by an agent (plan 2026-12-24-001) ──
  get_code_review_settings: { title: 'Get a project\'s code review settings', kind: 'read' },
  update_code_review_settings: { title: 'Change a project\'s code review settings', kind: 'write', idempotent: true },
  list_pull_requests: { title: 'List pull requests and their reviews', kind: 'read' },
  get_pull_request_review: { title: 'Get a pull request review', kind: 'read' },
  get_pull_request_build: { title: 'Get the report on a failed build', kind: 'read' },
  // Posts comments on the forge once the agent has read the change.
  request_pull_request_review: { title: 'Ask for a review of a pull request', kind: 'write', openWorld: true },
  // Starts a run of the author, which pushes its fixes to the forge.
  send_review_to_author: { title: 'Send a review to the pull request\'s author', kind: 'write', openWorld: true },

  // ── CRM ──
  list_companies: { title: 'List companies', kind: 'read' },
  get_company: { title: 'Get a company', kind: 'read' },
  get_company_overview: { title: 'Get a company overview', kind: 'read' },
  create_company: { title: 'Create a company', kind: 'write' },
  update_company: { title: 'Edit a company', kind: 'write', idempotent: true },
  get_client_portal: { title: 'Get a client portal and what it shows', kind: 'read' },
  set_client_portal: { title: 'Turn a client portal on or off, or change what it shows', kind: 'write', idempotent: true },
  // The old address stops working for everyone who has it, for good.
  renew_client_portal_link: { title: 'Replace a client portal link', kind: 'destructive' },
  list_contacts: { title: 'List contacts', kind: 'read' },
  get_contact: { title: 'Get a contact', kind: 'read' },
  create_contact: { title: 'Create a contact', kind: 'write' },
  update_contact: { title: 'Edit a contact', kind: 'write', idempotent: true },
  list_notes: { title: 'List CRM notes', kind: 'read' },
  create_note: { title: 'Create a CRM note', kind: 'write' },
  update_note: { title: 'Rewrite a CRM note', kind: 'destructive', idempotent: true },
  list_leads: { title: 'List leads', kind: 'read' },
  get_lead: { title: 'Get a lead', kind: 'read' },
  create_lead: { title: 'Create a lead', kind: 'write' },
  update_lead: { title: 'Edit a lead', kind: 'write', idempotent: true },
  convert_lead: { title: 'Convert a lead into a deal', kind: 'write' },
  list_deals: { title: 'List deals', kind: 'read' },
  get_deal: { title: 'Get a deal', kind: 'read' },
  list_deal_stages: { title: 'List pipeline stages', kind: 'read' },
  create_deal: { title: 'Create a deal', kind: 'write' },
  update_deal: { title: 'Edit a deal', kind: 'write', idempotent: true },
  move_deal: { title: 'Move a deal to a stage', kind: 'write', idempotent: true },
  get_sales_work: { title: 'Get the sales work queue', kind: 'read' },
  list_sales_activities: { title: 'List sales activities', kind: 'read' },
  schedule_sales_activity: { title: 'Schedule a sales activity', kind: 'write' },
  update_sales_activity: { title: 'Edit a sales activity', kind: 'write', idempotent: true },
  complete_sales_activity: { title: 'Complete a sales activity', kind: 'write' },
  cancel_sales_activity: { title: 'Cancel a sales activity', kind: 'write', idempotent: true },
  list_sales_playbooks: { title: 'List sales templates and sequences', kind: 'read' },
  save_sales_message_template: { title: 'Save a sales message template', kind: 'write' },
  save_sales_sequence: { title: 'Save a sales sequence', kind: 'write' },
  manage_sales_sequence: { title: 'Enroll in or stop a sales sequence', kind: 'write' },

  // ── Knowledge base ──
  list_kb_spaces: { title: 'List knowledge base spaces', kind: 'read' },
  list_kb_pages: { title: 'List knowledge base pages', kind: 'read' },
  find_kb_page: { title: 'Find a knowledge base page', kind: 'read' },
  get_kb_page: { title: 'Get a knowledge base page', kind: 'read' },
  create_kb_page: { title: 'Create a knowledge base page', kind: 'write' },
  update_kb_page: { title: 'Rewrite a knowledge base page', kind: 'destructive', idempotent: true },

  // ── Finance ──
  list_overdue_invoices: { title: 'List overdue invoices', kind: 'read' },
  get_receivables_aging: { title: 'Get receivables aging', kind: 'read' },
  get_finance_summary: { title: 'Get the finance summary', kind: 'read' },
  get_money_by_month: { title: 'Get money in, out and owed by month', kind: 'read' },
  list_unbilled_time: { title: 'List unbilled time', kind: 'read' },
  get_project_profitability: { title: 'Get project profitability', kind: 'read' },
  get_labor_cost: { title: 'Get labor cost', kind: 'read' },
  preview_invoice_from_time: { title: 'Preview an invoice from unbilled time', kind: 'read' },
  create_invoice_from_time: { title: 'Draft an invoice from unbilled time', kind: 'write' },
  create_invoice_from_project: { title: 'Draft an invoice from a project', kind: 'write' },
  send_invoice: { title: 'Email an invoice to the client', kind: 'destructive', openWorld: true },
  // Emails nothing itself, but nothing takes it back: revenue is booked, the amounts lock and payment reminders may follow.
  mark_invoice_sent: { title: 'Mark an invoice as sent', kind: 'destructive' },
  preview_invoice_reminder: { title: 'Preview a payment reminder', kind: 'read' },
  send_invoice_reminder: { title: 'Email the client a payment reminder', kind: 'destructive', openWorld: true },
  record_payment: { title: 'Record a received payment', kind: 'write' },
  list_quotes: { title: 'List quotes', kind: 'read' },
  get_quote: { title: 'Get a quote', kind: 'read' },
  create_quote: { title: 'Create a quote', kind: 'write' },
  create_change_order: { title: 'Prepare a change order', kind: 'write' },
  list_invoices: { title: 'List invoices', kind: 'read' },
  get_invoice: { title: 'Get an invoice', kind: 'read' },
  get_invoice_options: { title: 'Get what an invoice can choose from', kind: 'read' },
  create_invoice: { title: 'Draft an invoice', kind: 'write' },
  update_invoice: { title: 'Edit an invoice', kind: 'write', idempotent: true },
  duplicate_invoice: { title: 'Copy an invoice', kind: 'write' },
  cancel_invoice: { title: 'Cancel an invoice', kind: 'destructive' },
  delete_invoice: { title: 'Delete an invoice', kind: 'destructive' },
  // Issues a document: it lowers what the client owes and the revenue.
  create_credit_note: { title: 'Credit an invoice', kind: 'destructive' },
  delete_credit_note: { title: 'Remove a credit note', kind: 'destructive' },
  update_payment: { title: 'Correct a payment', kind: 'write', idempotent: true },
  delete_payment: { title: 'Remove a payment', kind: 'destructive' },
  update_quote: { title: 'Edit a quote', kind: 'write', idempotent: true },
  send_quote: { title: 'Email a quote to the client', kind: 'destructive', openWorld: true },
  // Mails nothing itself, but the offer is fixed and open to the client from then on.
  mark_quote_sent: { title: 'Mark a quote as sent', kind: 'destructive' },
  // The invoice is a draft, but a quote without an answer is recorded as accepted for the client, and that stays.
  mark_quote_accepted: { title: 'Mark a quote as accepted', kind: 'destructive' },
  convert_quote_to_invoice: { title: 'Turn a quote into a draft invoice', kind: 'destructive' },
  delete_quote: { title: 'Delete a quote', kind: 'destructive' },
  get_document_numbering: { title: 'Get how documents are numbered', kind: 'read' },
  set_document_numbering: { title: 'Change how documents are numbered', kind: 'write', idempotent: true },
  list_expenses: { title: 'List expenses', kind: 'read' },
  list_expense_categories: { title: 'List expense categories', kind: 'read' },
  create_expense_category: { title: 'Create an expense category', kind: 'write' },
  create_expense: { title: 'Record an expense', kind: 'write' },
  update_expense: { title: 'Edit an expense', kind: 'write', idempotent: true },
  delete_expense: { title: 'Delete an expense', kind: 'destructive' },
  list_projects_without_rate: { title: 'List client projects with no hourly rate', kind: 'read' },
  set_person_rate: { title: 'Set one person\'s hourly rate on a project', kind: 'write', idempotent: true },
  // Nothing takes a rate off logged hours again.
  apply_rate_to_unbilled_time: { title: 'Price unbilled hours that have no rate', kind: 'destructive', idempotent: true },
  // Can leave a rule that emails clients later with nobody asked again; a
  // call that only leaves drafts, or pauses, does not wait (MCP_SOMETIMES_APPROVAL_TOOLS).
  list_recurring_invoices: { title: 'List recurring invoices', kind: 'read' },
  create_recurring_invoice: { title: 'Create a recurring invoice', kind: 'destructive', openWorld: true },
  update_recurring_invoice: { title: 'Change, pause or resume a recurring invoice', kind: 'destructive', idempotent: true, openWorld: true },
  delete_recurring_invoice: { title: 'Delete a recurring invoice', kind: 'destructive' },
  // A rule that is on emails clients by itself, as a recurring invoice with autoSend does.
  list_reminder_rules: { title: 'List payment reminder rules', kind: 'read' },
  preview_payment_reminder: { title: 'Preview the payment reminder letter', kind: 'read' },
  set_reminder_rule: { title: 'Add or change a payment reminder rule', kind: 'destructive', idempotent: true, openWorld: true },
  delete_reminder_rule: { title: 'Delete a payment reminder rule', kind: 'destructive' },

  // ── People ──
  get_team_availability: { title: 'Get team availability', kind: 'read' },
  list_pending_leave: { title: 'List pending leave requests', kind: 'read' },
  request_leave: { title: 'Request leave', kind: 'write' },
  approve_leave: { title: 'Approve a leave request', kind: 'write', idempotent: true },
  get_recruitment_pipeline: { title: 'Get the recruitment pipeline', kind: 'read' },
  create_job_opening: { title: 'Create a job opening', kind: 'write' },
  move_applicant: { title: 'Move an applicant to a stage', kind: 'write', idempotent: true },

  // ── Content ──
  // Brands, their accounts and rubrics, and the networks accounts live on.
  // An agent sets them up as a person with its project role does (KD8 of the
  // content plan, revised): plain writes, no proposal. Deleting a brand is
  // destructive, as every delete is, so a run that asks before irreversible
  // actions still waits for a person there.
  list_brands: { title: 'List content brands', kind: 'read' },
  get_brand: { title: 'Get a brand card', kind: 'read' },
  create_brand: { title: 'Create a content brand', kind: 'write' },
  update_brand: { title: 'Change a brand card', kind: 'write' },
  delete_brand: { title: 'Delete a content brand', kind: 'destructive' },
  list_networks: { title: 'List content networks', kind: 'read' },
  create_network: { title: 'Add a content network', kind: 'write' },
  update_network: { title: 'Edit a content network', kind: 'write', idempotent: true },
  add_brand_account: { title: 'Add an account to a brand', kind: 'write' },
  update_brand_account: { title: 'Edit a brand\'s account', kind: 'write', idempotent: true },
  set_rubrics: { title: 'Set a brand\'s rubrics', kind: 'write', idempotent: true },
  // Connecting a channel is the consent to publish what is approved after it.
  connect_channel: { title: 'Connect an account to its Telegram channel', kind: 'write', idempotent: true, openWorld: true },
  disconnect_channel: { title: 'Disconnect an account from its channel', kind: 'write', idempotent: true },
  // Publications (U4 of the content plan). A person decides whether one goes
  // out: they approve it in the app or tell their agent to, so
  // approve_content and return_content are plain writes that every
  // description limits to a person's word (KD6, revised 2026-12-01).
  // update_content replaces the text,
  // and waits only when it rewrites text someone else wrote or changes an
  // approved publication; upsert_content waits only when it overwrites by
  // force (MCP_SOMETIMES_APPROVAL_TOOLS).
  list_content: { title: 'List publications', kind: 'read' },
  get_content: { title: 'Get a publication', kind: 'read' },
  list_to_publish: { title: 'List publications to publish now', kind: 'read' },
  // The rules and the task the editor's AI gets, for an agent to write by.
  get_writing_brief: { title: 'Get a writing brief for a publication', kind: 'read' },
  create_content: { title: 'Create a publication', kind: 'write' },
  update_content: { title: 'Change a publication', kind: 'destructive', idempotent: true },
  upsert_content: { title: 'Create or update a publication by key', kind: 'write', idempotent: true },
  submit_for_review: { title: 'Submit a publication for review', kind: 'write' },
  approve_content: { title: 'Approve publications', kind: 'write' },
  return_content: { title: 'Return a publication for corrections', kind: 'write' },
  mark_published: { title: 'Mark a publication published', kind: 'write' },
  // Sends it out of ordi, and a post cannot be called back.
  publish_content_now: { title: 'Publish an approved publication now', kind: 'destructive', openWorld: true },
  settle_content_delivery: { title: 'Settle what became of an unfinished publishing', kind: 'write' },
  // Whoever holds the link approves (U6), but it goes nowhere by itself, and can be revoked.
  create_review_link: { title: 'Make a client approval link', kind: 'write' },
  list_review_links: { title: 'List client approval links', kind: 'read' },
  revoke_review_link: { title: 'Revoke a client approval link', kind: 'write', idempotent: true },
  duplicate_content: { title: 'Copy a publication to another account', kind: 'write' },
  pause_content: { title: 'Pause or resume a publication', kind: 'write' },
  comment_on_content: { title: 'Comment on a publication', kind: 'write' },
  delete_content: { title: 'Delete a publication', kind: 'destructive' },
  // The idea bank and the rubric balance (U5 of the content plan).
  list_ideas: { title: 'List content ideas', kind: 'read' },
  create_idea: { title: 'Add a content idea', kind: 'write' },
  update_idea: { title: 'Edit a content idea', kind: 'write', idempotent: true },
  delete_idea: { title: 'Delete a content idea', kind: 'destructive' },
  idea_to_content: { title: 'Make a publication of an idea', kind: 'write' },
  get_rubric_balance: { title: 'Get a brand\'s rubric balance', kind: 'read' },
  // CRM touches (U7 of the content plan): a comment or reply linked to a
  // lead, and a lead's reply logged as it arrives. A DM is never a
  // publication: it is logged with log_lead_reply or the sales-activity tools.
  link_content_to_lead: { title: 'Link a comment or reply to a lead', kind: 'write' },
  list_lead_touches: { title: 'List a lead\'s social touches', kind: 'read' },
  log_lead_reply: { title: 'Log a lead\'s reply', kind: 'write' },
  // The media library (U6). Media are part of what an approval covers, so
  // attaching or detaching on an approved publication waits for a person,
  // as update_content does; on a draft it runs at once
  // (MCP_SOMETIMES_APPROVAL_TOOLS).
  upload_asset: { title: 'Upload a media asset', kind: 'write' },
  list_assets: { title: 'List media assets', kind: 'read' },
  update_asset: { title: 'Edit a media asset', kind: 'write', idempotent: true },
  reject_asset_version: { title: 'Reject a version of a media asset', kind: 'write' },
  delete_asset: { title: 'Delete a media asset', kind: 'destructive' },
  attach_asset_to_content: { title: 'Attach media to a publication', kind: 'destructive', idempotent: true },
  detach_asset_from_content: { title: 'Detach media from a publication', kind: 'destructive', idempotent: true },
  // Suggestions (plan 2026-12-24-003). Accepting one runs another tool, so it
  // may do whatever that tool may, and waits for approval when that one would
  // (MCP_SOMETIMES_APPROVAL_TOOLS).
  list_suggestions: { title: 'List suggestions', kind: 'read' },
  get_suggestion: { title: 'Get a suggestion', kind: 'read' },
  edit_suggestion: { title: 'Edit what a suggestion will do', kind: 'write', idempotent: true },
  accept_suggestion: { title: 'Accept a suggestion', kind: 'destructive', openWorld: true },
  snooze_suggestion: { title: 'Put a suggestion off', kind: 'write', idempotent: true },
  dismiss_suggestion: { title: 'Dismiss a suggestion', kind: 'write', idempotent: true },
  reopen_suggestion: { title: 'Bring a suggestion back', kind: 'write', idempotent: true },
  get_suggestion_settings: { title: 'Get suggestion settings', kind: 'read' },
  update_suggestion_settings: { title: 'Change suggestion settings', kind: 'write', idempotent: true },
  // Skills (plan 2026-12-24-003, R23). Each save waits for the person on a
  // connection that asks (mcpCallNeedsApproval): it is what an agent is told later.
  list_skills: { title: 'List skills', kind: 'read' },
  get_skill: { title: 'Get a skill', kind: 'read' },
  create_skill: { title: 'Save a skill', kind: 'write' },
  update_skill: { title: 'Change a skill', kind: 'destructive', idempotent: true },
  delete_skill: { title: 'Delete a skill', kind: 'destructive' },
  // Automations (PRD 16.4): instructions ordi carries out by itself. What each
  // caller may do is the API's (apps/api/src/domains/automations/access.ts).
  list_automations: { title: 'List automations', kind: 'read' },
  get_automation: { title: 'Get an automation', kind: 'read' },
  get_automation_run: { title: 'Get a run of an automation', kind: 'read' },
  get_automation_options: { title: 'Get what an automation can choose from', kind: 'read' },
  list_automation_events: { title: 'List events an automation would start on', kind: 'read' },
  create_automation: { title: 'Create an automation', kind: 'write' },
  update_automation: { title: 'Change an automation', kind: 'destructive', idempotent: true },
  delete_automation: { title: 'Delete an automation', kind: 'destructive' },
  run_automation: { title: 'Run an automation now', kind: 'write' },
  try_automation: { title: 'Try an automation without changing anything', kind: 'write' },
  get_automation_trial: { title: 'Get the result of trying an automation', kind: 'read' },
  stop_automation_trial: { title: 'Stop trying an automation', kind: 'write', idempotent: true },
} as const satisfies Record<string, McpToolMeta>;

export type McpToolName = keyof typeof MCP_TOOLS;

/** The tools that change something: every one a dry run records instead of running. */
export type McpWriteToolName = { [K in McpToolName]: (typeof MCP_TOOLS)[K]['kind'] extends 'read' ? never : K }[McpToolName];

/** The tools a connection with tools on demand lists, in catalog order. */
export function mcpCoreTools(): McpToolName[] {
  return (Object.keys(MCP_TOOLS) as McpToolName[]).filter((name) => (MCP_TOOLS[name] as McpToolMeta).core === true);
}

/**
 * The tools an agent run loads up front, in catalog order: the core tools and
 * the ones the agent brief names (runCore).
 */
export function mcpRunCoreTools(): McpToolName[] {
  return (Object.keys(MCP_TOOLS) as McpToolName[]).filter((name) => {
    const meta = MCP_TOOLS[name] as McpToolMeta;
    return meta.core === true || meta.runCore === true;
  });
}

/** Tool names of one kind, in catalog order – what Settings → MCP lists. */
export function mcpToolsOfKind(...kinds: McpToolKind[]): McpToolName[] {
  return (Object.keys(MCP_TOOLS) as McpToolName[]).filter((name) => kinds.includes(MCP_TOOLS[name].kind));
}

/**
 * Destructive or write tools only some of whose calls wait for approval
 * under the confirm policy `irreversible`:
 * - update_task, when the call replaces the task's text or its title
 *   (UPDATE_TASK_REWRITE_FIELDS). Moving it – status, cycle, milestone,
 *   dates, priority, labels, assignees, custom fields, parent, links – runs
 *   at once (ORD-47: the assistant's bulk "move these to the next cycle").
 *   Its kind stays `destructive`: a call can still rewrite the body, and
 *   the hint a client reads says so.
 * - upsert_task, whenever it would update a task that exists – the rewrite
 *   update_task proposes – unless it is the agent re-running its own
 *   untouched content: the stored fingerprint still matches (no person
 *   changed title, text, date or status since), no force, and no field set
 *   outside the fingerprint (assignees, labels, priority, milestone, links,
 *   custom fields but the key). Creating and skipping never wait; the tool
 *   decides that itself (packages/mcp/src/tasks.ts).
 * - update_content, when it would rewrite a publication's text that the
 *   caller did not write (the card's textBy), or change what an approved
 *   publication's snapshot holds (text, account, type, time, target), which
 *   withdraws a person's approval. Editing its own draft – fixing the
 *   warnings, setting the time or rubric – runs at once.
 * - upsert_content, when it would update a publication with force: over a
 *   change made another way since the last upsert, or one a person has in
 *   review or approved. Without force the API refuses those outright, so an
 *   agent re-running its own untouched plan, and creating, run at once.
 * - attach_asset_to_content and detach_asset_from_content, when the
 *   publication is approved (or paused from approved): its media are part
 *   of the snapshot, so the change withdraws a person's approval. On a
 *   draft they run at once.
 * - create_recurring_invoice with autoSend, and update_recurring_invoice
 *   when the rule it leaves is running with autoSend: that rule emails the
 *   client later with nobody asked again. The API asks for finance.send in
 *   the same cases. Leaving drafts, pausing and turning autoSend off run at
 *   once.
 * - set_reminder_rule, unless it turns the rule off (active false): a rule
 *   that is on emails clients by itself.
 * - accept_suggestion, when the tool the suggestion's action runs would wait
 *   itself (packages/mcp/src/suggestions.ts).
 * - approve_content and pause_content with resume, when the account is
 *   connected to a channel: ordi then publishes what is approved by itself,
 *   which nobody can call back (publish_content_now, KD7). For any other
 *   account they run at once.
 * - create_skill, always: nothing is overwritten, so it is a plain write to a
 *   client, but a skill is an instruction an agent follows later, and only a
 *   person saves one.
 * - create_automation, always, for the same reason; update_automation, unless
 *   all it does is switch the automation off, which starts nothing.
 * They decide in their handlers, after reading the publication
 * (packages/mcp/src/content.ts, content-media.ts), or the rule
 * (finance-recurring.ts, finance-reminders.ts); update_task and
 * create_recurring_invoice by their arguments (mcpCallNeedsApproval).
 */
export const MCP_SOMETIMES_APPROVAL_TOOLS = [
  'upsert_task', 'update_task', 'update_content', 'upsert_content', 'attach_asset_to_content', 'detach_asset_from_content',
  'create_recurring_invoice', 'update_recurring_invoice', 'set_reminder_rule',
  'accept_suggestion', 'create_skill',
  'approve_content', 'pause_content',
  'create_automation', 'update_automation',
] as const satisfies readonly McpToolName[];

/** The update_task arguments that replace what people wrote: a call that sets one of them waits for approval. */
export const UPDATE_TASK_REWRITE_FIELDS = ['title', 'text'] as const;

const SOMETIMES = new Set<string>(MCP_SOMETIMES_APPROVAL_TOOLS);

/**
 * Tools that store their own proposals, once they have read what the call
 * would change: the MCP server leaves their handlers as they are under the
 * confirm policy (packages/mcp/src/annotations.ts). Each passes the record it
 * found as the proposal's target, and an approved call is pinned to it.
 */
export const MCP_SELF_PROPOSING_TOOLS = [
  'upsert_task', 'delete_brand', 'update_content', 'upsert_content', 'attach_asset_to_content', 'detach_asset_from_content',
  'update_recurring_invoice', 'set_reminder_rule',
  'accept_suggestion',
  'approve_content', 'pause_content',
] as const satisfies readonly McpToolName[];

/** The self-proposing tools whose approved call refuses when its key now names another record (pinnedUpsertTarget). */
export const MCP_PINNED_UPSERT_TOOLS = ['upsert_task', 'upsert_content'] as const satisfies readonly McpToolName[];

/**
 * Whether every call to this tool waits for a person's approval on a
 * connection with the confirm policy `irreversible`: the destructive tools
 * but those that wait only sometimes.
 */
export function mcpToolNeedsApproval(name: string): boolean {
  return (MCP_TOOLS as Record<string, McpToolMeta>)[name]?.kind === 'destructive' && !SOMETIMES.has(name);
}

/** The tools whose every call waits for approval under that policy, in catalog order. */
export function mcpApprovalTools(): McpToolName[] {
  return (Object.keys(MCP_TOOLS) as McpToolName[]).filter(mcpToolNeedsApproval);
}

/**
 * Whether this call, with these validated arguments, waits for approval
 * under that policy before it runs. upsert_task, update_content and
 * upsert_content answer false here: whether the call overwrites something, and
 * for approve_content and pause_content whether ordi would publish it, is
 * known only once the handler has read the record, and it proposes by
 * itself then (MCP_SELF_PROPOSING_TOOLS).
 */
export function mcpCallNeedsApproval(name: string, args: Record<string, unknown> | undefined): boolean {
  if (mcpToolNeedsApproval(name)) return true;
  if (name === 'create_skill' || name === 'create_automation') return true;
  if (name === 'update_automation') return automationChange(args) !== 'switch_off';
  if (name === 'update_task') return UPDATE_TASK_REWRITE_FIELDS.some((f) => args?.[f] !== undefined);
  if (name === 'create_recurring_invoice') return args?.autoSend === true;
  return false;
}

/**
 * What an edit of an automation does: only switches it off, only switches it
 * on, or changes what will run (`save`). `version`, `rev` and the id say which
 * automation is meant, not what becomes of it.
 */
export function automationChange(args: Record<string, unknown> | undefined): 'switch_off' | 'switch_on' | 'save' {
  const set = Object.entries(args ?? {}).filter(([k, v]) => v !== undefined && !['automationId', 'version', 'rev'].includes(k));
  if (set.length !== 1 || set[0]![0] !== 'enabled') return 'save';
  return set[0]![1] === false ? 'switch_off' : 'switch_on';
}

/**
 * Whether the call saves what an automation will do. From a person's own
 * agent such a call waits for its owner even with "Ask before irreversible
 * actions" off: the automation would run with access the agent does not have.
 */
export function savesAutomation(name: string, args: Record<string, unknown> | undefined): boolean {
  return name === 'create_automation' || (name === 'update_automation' && automationChange(args) === 'save');
}

/** Whether a call waits for approval under that policy: every time, never, or as the record it names turns out to be. */
export type McpCallApproval = 'always' | 'maybe' | 'never';

export function mcpCallApproval(name: string, args: Record<string, unknown> | undefined): McpCallApproval {
  if (mcpCallNeedsApproval(name, args)) return 'always';
  return (MCP_SELF_PROPOSING_TOOLS as readonly string[]).includes(name) && SOMETIMES.has(name) ? 'maybe' : 'never';
}

/**
 * The requests that are not a GET and still only read: the writing brief,
 * whose text comes in the body, and the events an automation would start on,
 * whose filters do. A dry run may make these (get_writing_brief and
 * list_automation_events need them) and no other: packages/mcp/src/dry-run.ts keeps its client to
 * them, and the API its token (core/auth.ts).
 */
export const DRY_RUN_READING_POSTS: readonly string[] = ['/content/writing-brief', '/automations/matching-events'];
