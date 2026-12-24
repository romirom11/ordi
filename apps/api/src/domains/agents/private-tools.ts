/**
 * Tools whose calls stay out of the run log (content plan 2026-11-30-001).
 *
 * Everyone who reads a task reads its runs, a guest of the project included,
 * and the run log carries each tool's arguments and the start of its result.
 * The brand tools carry the brand card, which a guest may never read: their
 * arguments (create_brand's and update_brand's are card content, set_rubrics'
 * the brand's plan) and their results are recorded as a neutral line, with
 * the tool's name and nothing else. The network tools go the same way, with
 * the rest of the brand setup.
 *
 * The publication tools (U4) are kept out the same way: their arguments and
 * results carry a publication's text, which a guest reads only from review
 * on and never as a draft, and the text-check warnings, which quote the
 * brand card's bans. A line names a publication only by its id.
 *
 * The idea tools (U5) are kept out too: an idea is working material a guest
 * of the project never sees, and the rubric balance lists the topics of
 * publications without a rubric, drafts among them.
 * The media library tools (U6) too: the library is the team's and a guest
 * never sees it, and their results carry asset titles and tags.
 *
 * The CRM touch tools (U7) are kept out too: link_content_to_lead and
 * list_lead_touches carry a publication's topic and links, and
 * log_lead_reply carries a prospect's own words, a DM included. Their lines
 * are neutral: no id and no text, not even the publication's or the lead's.
 *
 * The client portal tools are kept out for their result: the portal's url
 * opens the client's invoices to whoever has it.
 *
 * The finance tools are kept out too, every one in the Finance section of the
 * catalog (finance-run-log.test.ts holds the two together): amounts, hourly
 * rates, costs and client emails need finance permissions, and a reader of
 * the task may have none. The tools for a project's rates and its budget,
 * listed with the project's, go with them, and get_company_overview for the
 * receivables it carries. Their lines name no record. create_project and
 * get_project_draft go too: a budget and a quote's lines travel in them.
 *
 * The tools that answer with a whole deal are kept out for the project they
 * name: the agent may open it, and a guest of the project it works in may not.
 *
 * The skill tools (plan 2026-12-24-003, R23) are kept out too: a skill is
 * private until its owner shares it, and a task's run is read by everyone on
 * its project. A line names a skill only by its id, which opens nothing.
 *
 * The automation tools (PRD §16.4) for the same reason: a personal one is its
 * owner's alone, and a report says whatever its run could read.
 *
 * The scope and client request tools (plan 2026-12-24-005) too: what a client
 * asked for and whether it is outside the scope is never a guest's to read.
 *
 * Pure, so the worker and the API share it: the worker keeps the result of
 * such a call out of what it sends, and the API (run-events.ts) rewrites the
 * events again before they are stored or streamed, whoever sent them.
 */

/** The finance tools' lines: nothing of the call is in them, so each is one fixed text. */
const FINANCE_LINES: Record<string, string> = {
  get_company_overview: "read a client's overview",
  get_project_rates: "read a project's hourly rates",
  set_project_rate: "set a project's hourly rate",
  get_project_budget: "read a project's budget",
  set_project_budget: "set a project's budget",
  remove_project_budget: "removed a project's budget",
  list_overdue_invoices: 'listed overdue invoices',
  get_receivables_aging: 'read what clients owe by age',
  get_finance_summary: 'read the finance summary',
  get_money_by_month: 'read money by month',
  list_unbilled_time: 'listed unbilled hours',
  get_project_profitability: "read a project's profitability",
  get_labor_cost: 'read labor cost',
  preview_invoice_from_time: 'previewed an invoice from hours',
  create_invoice_from_time: 'drafted an invoice from hours',
  create_invoice_from_project: 'drafted an invoice from a project',
  send_invoice: 'emailed an invoice',
  mark_invoice_sent: 'marked an invoice sent',
  record_payment: 'recorded a payment',
  list_quotes: 'listed quotes',
  get_quote: 'read a quote',
  create_quote: 'drafted a quote',
  create_change_order: 'drafted a change order',
  update_quote: 'changed a quote',
  send_quote: 'emailed a quote',
  mark_quote_sent: 'marked a quote sent',
  mark_quote_accepted: 'marked a quote accepted',
  convert_quote_to_invoice: 'turned a quote into an invoice',
  delete_quote: 'deleted a quote',
  list_invoices: 'listed invoices',
  get_invoice: 'read an invoice',
  get_invoice_options: 'read what an invoice can choose from',
  create_invoice: 'drafted an invoice',
  update_invoice: 'changed an invoice',
  duplicate_invoice: 'copied an invoice',
  cancel_invoice: 'canceled an invoice',
  delete_invoice: 'deleted an invoice',
  create_credit_note: 'credited an invoice',
  delete_credit_note: 'removed a credit note',
  update_payment: 'corrected a payment',
  delete_payment: 'removed a payment',
  get_document_numbering: 'read how documents are numbered',
  set_document_numbering: 'changed how documents are numbered',
  list_expenses: 'listed expenses',
  list_expense_categories: 'listed expense categories',
  create_expense_category: 'added an expense category',
  create_expense: 'recorded an expense',
  update_expense: 'changed an expense',
  delete_expense: 'deleted an expense',
  list_projects_without_rate: 'listed projects without an hourly rate',
  set_person_rate: "set a person's hourly rate",
  apply_rate_to_unbilled_time: 'priced unbilled hours',
  list_recurring_invoices: 'listed recurring invoices',
  create_recurring_invoice: 'added a recurring invoice',
  update_recurring_invoice: 'changed a recurring invoice',
  delete_recurring_invoice: 'deleted a recurring invoice',
  list_reminder_rules: 'listed payment reminder rules',
  preview_payment_reminder: 'read the payment reminder letter',
  set_reminder_rule: 'set a payment reminder rule',
  delete_reminder_rule: 'deleted a payment reminder rule',
};

const LINES: Record<string, (input: unknown) => string> = {
  // Both may carry what a project may cost and what its quote says.
  get_project_draft: () => 'read a project draft',
  create_project: (input) => {
    const key = (input as { key?: unknown } | null)?.key;
    return typeof key === 'string' && /^[A-Z]{2,5}$/.test(key) ? `created project ${key}` : 'created a project';
  },
  get_deal: (input) => byId(input, 'read deal', 'read a deal', 'dealId'),
  update_deal: (input) => byId(input, 'changed deal', 'changed a deal', 'dealId'),
  move_deal: (input) => byId(input, 'moved deal', 'moved a deal', 'dealId'),
  ...Object.fromEntries(Object.entries(FINANCE_LINES).map(([name, line]) => [name, () => line])),
  get_scope: () => 'read a scope',
  set_scope: () => 'changed a scope',
  list_client_requests: () => 'listed client requests',
  create_client_request: () => 'recorded a client request',
  get_scope_check: () => 'read a client request',
  set_request_verdict: () => 'decided about a client request',
  list_brands: () => 'listed brands',
  get_brand: (input) => {
    const ref = typeof (input as { brand?: unknown } | null)?.brand === 'string' ? (input as { brand: string }).brand.trim() : '';
    // An id names nothing; a name is the brand's, so it is left out.
    return /^[0-9a-hjkmnp-tv-z]{26}$/i.test(ref) ? `read brand ${ref}` : 'read a brand';
  },
  create_brand: () => 'created a brand',
  update_brand: () => 'changed a brand',
  delete_brand: () => 'deleted a brand',
  list_networks: () => 'listed networks',
  create_network: () => 'added a network',
  update_network: () => 'changed a network',
  add_brand_account: () => 'added an account to a brand',
  update_brand_account: () => "changed a brand's account",
  set_rubrics: () => "set a brand's rubrics",
  connect_channel: () => 'connected an account to a channel',
  disconnect_channel: () => 'disconnected an account from its channel',
  list_content: () => 'listed publications',
  get_content: (input) => byId(input, 'read publication', 'read a publication'),
  get_writing_brief: () => 'read a writing brief',
  list_to_publish: () => 'listed publications to publish',
  create_content: () => 'created a publication',
  update_content: (input) => byId(input, 'changed publication', 'changed a publication'),
  upsert_content: () => 'wrote a publication by key',
  submit_for_review: (input) => byId(input, 'submitted publication', 'submitted a publication'),
  mark_published: (input) => byId(input, 'marked published publication', 'marked a publication published'),
  publish_content_now: (input) => byId(input, 'published publication', 'published a publication'),
  settle_content_delivery: (input) => byId(input, 'settled the publishing of publication', 'settled the publishing of a publication'),
  create_review_link: () => 'made a client approval link',
  list_review_links: () => 'listed client approval links',
  revoke_review_link: () => 'revoked a client approval link',
  duplicate_content: (input) => byId(input, 'copied publication', 'copied a publication'),
  approve_content: () => 'approved publications',
  return_content: (input) => byId(input, 'returned publication', 'returned a publication'),
  pause_content: (input) => ((input as { resume?: unknown } | null)?.resume === true
    ? byId(input, 'resumed publication', 'resumed a publication')
    : byId(input, 'paused publication', 'paused a publication')),
  comment_on_content: (input) => byId(input, 'commented on publication', 'commented on a publication'),
  delete_content: (input) => byId(input, 'deleted publication', 'deleted a publication'),
  list_ideas: () => 'listed ideas',
  create_idea: () => 'added an idea',
  update_idea: () => 'changed an idea',
  delete_idea: () => 'deleted an idea',
  idea_to_content: (input) => byId(input, 'made a publication of idea', 'made a publication of an idea'),
  get_rubric_balance: () => 'read a rubric balance',
  link_content_to_lead: (input) => ((input as { unlink?: unknown } | null)?.unlink === true
    ? 'unlinked a publication from the CRM'
    : 'linked a publication to the CRM'),
  list_lead_touches: () => 'listed social touches',
  log_lead_reply: () => "logged a lead's reply",
  upload_asset: () => 'uploaded a media asset',
  list_assets: () => 'listed media assets',
  update_asset: () => 'changed a media asset',
  reject_asset_version: () => 'rejected a version of a media asset',
  delete_asset: () => 'deleted a media asset',
  attach_asset_to_content: (input) => byId(input, 'attached media to publication', 'attached media to a publication'),
  get_client_portal: () => 'read a client portal',
  set_client_portal: () => 'switched a client portal',
  renew_client_portal_link: () => 'replaced a client portal link',
  preview_invoice_reminder: (input) => byId(input, 'read the reminder about invoice', 'read a payment reminder', 'invoiceId'),
  send_invoice_reminder: (input) => byId(input, 'sent a reminder about invoice', 'sent a payment reminder', 'invoiceId'),
  detach_asset_from_content: (input) => byId(input, 'detached media from publication', 'detached media from a publication'),
  list_skills: () => 'listed skills',
  get_skill: (input) => byId(input, 'read skill', 'read a skill', 'skillId'),
  create_skill: () => 'saved a skill',
  update_skill: (input) => byId(input, 'changed skill', 'changed a skill', 'skillId'),
  delete_skill: (input) => byId(input, 'deleted skill', 'deleted a skill', 'skillId'),
  list_automations: () => 'listed automations',
  get_automation: (input) => byId(input, 'read automation', 'read an automation', 'automationId'),
  get_automation_run: (input) => byId(input, 'read a run of automation', 'read a run of an automation', 'automationId'),
  get_automation_options: () => 'read what an automation can choose from',
  list_automation_events: () => 'listed events an automation would start on',
  create_automation: () => 'created an automation',
  update_automation: (input) => byId(input, 'changed automation', 'changed an automation', 'automationId'),
  delete_automation: (input) => byId(input, 'deleted automation', 'deleted an automation', 'automationId'),
  run_automation: (input) => byId(input, 'started automation', 'started an automation', 'automationId'),
  try_automation: (input) => byId(input, 'tried automation', 'tried an automation', 'automationId'),
  get_automation_trial: () => 'read what trying an automation did',
  stop_automation_trial: () => 'stopped trying an automation',
};

const ID = /^[0-9a-hjkmnp-tv-z]{26}$/i;

/** "<verb> <id>" when the call names its record by an id, else the line without one. */
function byId(input: unknown, verb: string, otherwise: string, key = 'id'): string {
  const value = (input as Record<string, unknown> | null)?.[key];
  const id = typeof value === 'string' ? value.trim() : '';
  return ID.test(id) ? `${verb} ${id}` : otherwise;
}

/** The tool's own name, whatever the runtime prefixed it with (`mcp__ordi__get_brand`). */
function baseName(name: string): string {
  const parts = name.split('__');
  return parts[parts.length - 1] ?? name;
}

/** Is this one of the tools whose calls stay out of the log? */
export function isPrivateTool(name: unknown): boolean {
  return typeof name === 'string' && baseName(name) in LINES;
}

/** A line this module wrote: the worker's, which the API keeps as it is. */
const WRITTEN = new RegExp(`^(${[
  'created project [A-Z]{2,5}', '(?:read|changed|moved) deal [0-9a-hjkmnp-tv-z]{26}', '(?:read|changed|moved) a deal',
  'listed brands', 'read a brand', 'read brand [0-9a-hjkmnp-tv-z]{26}', 'proposed a brand change',
  'created a brand', 'changed a brand', 'deleted a brand', 'listed networks', 'added a network', 'changed a network',
  'added an account to a brand', "changed a brand's account", "set a brand's rubrics",
  'connected an account to a channel', 'disconnected an account from its channel',
  'listed publications', 'read a writing brief', 'listed publications to publish', 'created a publication', 'wrote a publication by key', 'approved publications',
  '(?:read|changed|submitted|marked published|published|settled the publishing of|copied|returned|resumed|paused|commented on|deleted) publication [0-9a-hjkmnp-tv-z]{26}',
  'made a client approval link', 'listed client approval links', 'revoked a client approval link',
  'read a publication', 'changed a publication', 'submitted a publication', 'marked a publication published', 'published a publication', 'settled the publishing of a publication', 'copied a publication',
  'returned a publication', 'resumed a publication', 'paused a publication', 'commented on a publication', 'deleted a publication',
  'listed ideas', 'added an idea', 'changed an idea', 'deleted an idea', 'made a publication of idea [0-9a-hjkmnp-tv-z]{26}', 'made a publication of an idea', 'read a rubric balance',
  'linked a publication to the CRM', 'unlinked a publication from the CRM', 'listed social touches', "logged a lead's reply",
  'uploaded a media asset', 'listed media assets', 'changed a media asset', 'rejected a version of a media asset', 'deleted a media asset',
  '(?:attached media to|detached media from) publication [0-9a-hjkmnp-tv-z]{26}',
  'attached media to a publication', 'detached media from a publication', 'read a client portal', 'switched a client portal', 'replaced a client portal link',
  '(?:read the|sent a) reminder about invoice [0-9a-hjkmnp-tv-z]{26}', 'read a payment reminder', 'sent a payment reminder',
  'listed skills', '(?:read|changed|deleted) skill [0-9a-hjkmnp-tv-z]{26}', 'read a skill', 'saved a skill', 'changed a skill', 'deleted a skill',
  'listed automations', '(?:read|read a run of|changed|deleted|started|tried) automation [0-9a-hjkmnp-tv-z]{26}', '(?:read|read a run of|created|changed|deleted|started|tried) an automation',
  'read what an automation can choose from', 'listed events an automation would start on', 'read what trying an automation did', 'stopped trying an automation',
].join('|')})$`, 'i');

/** The line that stands for such a call's arguments, or null for any other tool. */
export function privateToolLine(name: unknown, input: unknown): string | null {
  if (typeof name !== 'string') return null;
  const line = LINES[baseName(name)];
  if (!line) return null;
  return typeof input === 'string' && WRITTEN.test(input) ? input : line(input);
}

/** What stands for such a call's result. */
export const PRIVATE_RESULT_TEXT = 'The result is not kept in the run log: it holds a brand card, a publication, an idea, a lead\'s words, a deal, the media library, a client portal\'s link, a skill, an automation, a client\'s request or finance figures.';
