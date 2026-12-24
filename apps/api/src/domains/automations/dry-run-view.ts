/**
 * A dry run's calls as its person reads them (plan 2026-12-24-003, R24):
 * which record each is about, by name, what it would become and the start of
 * the text it would write. The sentence itself is the web app's, in the
 * reader's language (components/automations/dryRunWords.ts).
 *
 * As with a proposal (agents/proposal-summary.ts) nothing of it is stored:
 * names are resolved now, under the reader's own access, and where they may
 * not open the record the arguments are withheld with it: a team agent may
 * see what the person trying it does not. It takes both: the record the call
 * is about, and the permission to read what it would write there (Shape.needs:
 * a quote for a client is finance, not CRM). That fails closed: without either
 * the call is only its sentence. A run that acted as the reader themselves
 * hides nothing.
 */
import { getDb, schema, eq, and, isNull, inArray, sql } from '@ordi/db';
import { clientRequestPath, companyPath, dealPath, leadPath, type DryRunCallView, type McpCallApproval, type McpWriteToolName, type Permission } from '@ordi/shared';
import type { Actor } from '../../context';
import { assertProject, isGuest } from '../../core/access';
import { runMayNot } from '../agents/dry-run-calls';
import { readerScope, resolveTarget, type ProposalTarget, type ReaderScope } from '../agents/proposal-summary';
import { isPayrollCategory, seesPayroll } from '../finance/payroll';
import { findRecurring } from '../finance/recurring-rules';
import { loadRequest } from '../scope/requests';

const {
  agentDryRunCalls, companies, contacts, leads, deals, dealStages, kbSpaces, milestones, cycles, taskStatuses, users, applicants, applicantStages, salesActivities, projects,
  contentAccounts, contentAssetVersions, contentBrands, gitPullRequests, pullRequestReviews, projectRepositories,
} = schema;

export type CallRow = Pick<typeof agentDryRunCalls.$inferSelect, 'id' | 'seq' | 'tool' | 'connector' | 'arguments' | 'approval'>;
type Args = Record<string, unknown>;

const HIDDEN: ProposalTarget = { label: null, context: null, link: null };
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isId = (v: string): boolean => /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(v);

export type RecordKind =
  | 'task' | 'project' | 'company' | 'contact' | 'lead' | 'deal' | 'quote' | 'invoice' | 'note' | 'page' | 'space' | 'milestone' | 'cycle' | 'resource'
  | 'activity' | 'applicant' | 'brand' | 'account' | 'content' | 'idea' | 'asset' | 'assetVersion' | 'suggestion' | 'skill' | 'automation'
  | 'expense' | 'payment' | 'creditNote' | 'recurringInvoice' | 'reminderRule' | 'pullRequest' | 'review' | 'clientRequest';

const may = (actor: Actor, permission: Permission): boolean => actor.access.permissions.has(permission);

const RECORDS: Record<RecordKind, (actor: Actor, id: string, scope: ReaderScope) => Promise<ProposalTarget>> = {
  task: (a, id, s) => resolveTarget(a, 'update_task', { taskId: id }, s),
  project: (a, id, s) => resolveTarget(a, 'update_project', { project: id }, s),
  invoice: (a, id, s) => resolveTarget(a, 'send_invoice', { invoiceId: id }, s),
  note: (a, id, s) => resolveTarget(a, 'update_note', { noteId: id }, s),
  page: (a, id, s) => resolveTarget(a, 'update_kb_page', { pageId: id }, s),
  resource: (a, id, s) => resolveTarget(a, 'remove_project_resource', { resourceId: id }, s),
  // A brand is also given by its name, an account by its handle: the first the reader may open.
  brand: async (a, value, s) => {
    if (isId(value)) return resolveTarget(a, 'delete_brand', { brand: value }, s);
    const rows = await getDb().db.select({ id: contentBrands.id }).from(contentBrands)
      .where(and(sql`lower(${contentBrands.name}) = lower(${value})`, isNull(contentBrands.deletedAt)));
    return firstVisible(rows.map((r) => r.id), (id) => resolveTarget(a, 'delete_brand', { brand: id }, s));
  },
  account: async (a, value, s) => {
    const rows = await getDb().db.select({ brandId: contentAccounts.brandId }).from(contentAccounts)
      .where(isId(value) ? eq(contentAccounts.id, value) : sql`lower(ltrim(${contentAccounts.handle}, '@')) = lower(ltrim(${value}, '@'))`);
    return firstVisible(rows.map((r) => r.brandId), (id) => resolveTarget(a, 'delete_brand', { brand: id }, s));
  },
  assetVersion: async (a, id, s) => {
    const [r] = await getDb().db.select({ assetId: contentAssetVersions.assetId }).from(contentAssetVersions).where(eq(contentAssetVersions.id, id));
    return r ? resolveTarget(a, 'delete_asset', { id: r.assetId }, s) : HIDDEN;
  },
  // A sales activity is known by the deal or the lead it is for.
  activity: async (a, id, s) => {
    const [r] = await getDb().db.select({ dealId: salesActivities.dealId, leadId: salesActivities.leadId, companyId: salesActivities.companyId })
      .from(salesActivities).where(and(eq(salesActivities.id, id), isNull(salesActivities.deletedAt)));
    if (!r) return HIDDEN;
    return r.dealId ? RECORDS.deal(a, r.dealId, s) : r.leadId ? RECORDS.lead(a, r.leadId, s) : RECORDS.company(a, r.companyId, s);
  },
  content: (a, id, s) => resolveTarget(a, 'delete_content', { id }, s),
  idea: (a, id, s) => resolveTarget(a, 'delete_idea', { id }, s),
  asset: (a, id, s) => resolveTarget(a, 'delete_asset', { id }, s),
  suggestion: (a, id, s) => resolveTarget(a, 'accept_suggestion', { suggestionId: id }, s),
  skill: (a, id, s) => resolveTarget(a, 'update_skill', { skillId: id }, s),
  automation: (a, id, s) => resolveTarget(a, 'update_automation', { automationId: id }, s),
  company: async (a, id) => {
    if (!may(a, 'crm.read')) return HIDDEN;
    const [r] = await getDb().db.select({ name: companies.name }).from(companies).where(and(eq(companies.id, id), isNull(companies.deletedAt)));
    return r ? { label: r.name, context: null, link: companyPath(id) } : HIDDEN;
  },
  contact: async (a, id) => {
    if (!may(a, 'crm.read')) return HIDDEN;
    const [r] = await getDb().db.select({ first: contacts.firstName, last: contacts.lastName, company: companies.name, companyId: companies.id })
      .from(contacts).innerJoin(companies, eq(companies.id, contacts.companyId)).where(and(eq(contacts.id, id), isNull(contacts.deletedAt)));
    return r ? { label: `${r.first} ${r.last}`.trim(), context: r.company, link: companyPath(r.companyId) } : HIDDEN;
  },
  lead: async (a, id) => {
    if (!may(a, 'crm.read')) return HIDDEN;
    const [r] = await getDb().db.select({ title: leads.title, company: companies.name }).from(leads)
      .leftJoin(companies, eq(companies.id, leads.companyId)).where(and(eq(leads.id, id), isNull(leads.deletedAt)));
    return r ? { label: r.title, context: r.company, link: leadPath(id) } : HIDDEN;
  },
  deal: async (a, id) => {
    if (!may(a, 'deals.read')) return HIDDEN;
    const [r] = await getDb().db.select({ title: deals.title, company: companies.name }).from(deals)
      .leftJoin(companies, eq(companies.id, deals.companyId)).where(and(eq(deals.id, id), isNull(deals.deletedAt)));
    return r ? { label: r.title, context: r.company, link: dealPath(id) } : HIDDEN;
  },
  quote: (a, id, s) => resolveTarget(a, 'delete_quote', { quoteId: id }, s),
  expense: (a, id, s) => resolveTarget(a, 'delete_expense', { expenseId: id }, s),
  payment: (a, id, s) => resolveTarget(a, 'delete_payment', { paymentId: id }, s),
  creditNote: (a, id, s) => resolveTarget(a, 'delete_credit_note', { creditNoteId: id }, s),
  reminderRule: (a, id, s) => resolveTarget(a, 'delete_reminder_rule', { ruleId: id }, s),
  recurringInvoice: async (a, id) => {
    const rule = may(a, 'finance.read') ? await findRecurring(a, id) : null;
    return rule ? { label: rule.companyName, context: null, link: '/finance' } : HIDDEN;
  },
  // By its id or its address; it is of every project its repository is bound to, and one the reader can open is enough.
  pullRequest: async (_a, value, s) => {
    const rows = await getDb().db.select({ number: gitPullRequests.number, title: gitPullRequests.title, url: gitPullRequests.url, projectId: projectRepositories.projectId })
      .from(gitPullRequests).innerJoin(projectRepositories, eq(projectRepositories.repositoryId, gitPullRequests.repositoryId))
      .where(isId(value) ? eq(gitPullRequests.id, value) : eq(gitPullRequests.url, value));
    const open = await s.projectIds();
    const r = rows.find((x) => open.has(x.projectId));
    return r ? { label: `#${r.number} ${r.title}`, context: null, link: r.url || null } : HIDDEN;
  },
  // A review reads as the pull request it is of.
  review: async (a, id, s) => {
    const [r] = await getDb().db.select({ pullRequestId: pullRequestReviews.pullRequestId }).from(pullRequestReviews).where(eq(pullRequestReviews.id, id));
    return r ? RECORDS.pullRequest(a, r.pullRequestId, s) : HIDDEN;
  },
  // The team's alone: a guest of the project finds none.
  clientRequest: async (a, id, s) => {
    const r = await loadRequest(a, id).catch(() => null);
    const project = r ? await RECORDS.project(a, r.projectId, s) : HIDDEN;
    return !r || project.label === null ? HIDDEN : { label: r.title || textOf({ text: r.text }) || null, context: project.label, link: clientRequestPath(r.projectId, id) };
  },
  space: async (_a, id, s) => {
    if (!(await s.spaceIds()).has(id)) return HIDDEN;
    const [r] = await getDb().db.select({ name: kbSpaces.name }).from(kbSpaces).where(eq(kbSpaces.id, id));
    return r ? { label: r.name, context: null, link: `/kb/${id}` } : HIDDEN;
  },
  milestone: async (a, id, s) => inProject(a, s, await getDb().db.select({ name: milestones.name, projectId: milestones.projectId }).from(milestones).where(eq(milestones.id, id))),
  cycle: async (a, id, s) => inProject(a, s, await getDb().db.select({ name: cycles.name, projectId: cycles.projectId }).from(cycles).where(eq(cycles.id, id))),
  applicant: async (a, id) => {
    if (!may(a, 'people.recruit')) return HIDDEN;
    const [r] = await getDb().db.select({ name: applicants.name }).from(applicants).where(and(eq(applicants.id, id), isNull(applicants.deletedAt)));
    return r ? { label: r.name, context: null, link: null } : HIDDEN;
  },
};

async function firstVisible(ids: string[], resolve: (id: string) => Promise<ProposalTarget>): Promise<ProposalTarget> {
  for (const id of ids) {
    const target = await resolve(id);
    if (target.label !== null) return target;
  }
  return HIDDEN;
}

/** A milestone or a cycle: its own name, in a project the reader can open. */
async function inProject(actor: Actor, scope: ReaderScope, rows: { name: string; projectId: string }[]): Promise<ProposalTarget> {
  const project = rows[0] ? await RECORDS.project(actor, rows[0].projectId, scope) : HIDDEN;
  return project.label === null ? HIDDEN : { label: rows[0]!.name, context: project.label, link: project.link };
}

/** The record `id` names, for this reader; an id of no record of theirs reads as hidden. */
export function describeRecord(actor: Actor, kind: RecordKind, id: string, scope: ReaderScope = readerScope(actor)): Promise<ProposalTarget> {
  return RECORDS[kind](actor, id, scope);
}

type Becomes = 'status' | 'dealStage' | 'applicantStage' | 'people' | 'text';

interface Shape {
  /** The argument that names the record the call makes. */
  names?: string;
  /** The record it changes, or makes the new one in: the first of these its arguments give. */
  on?: [arg: string, kind: RecordKind][];
  /** The list of records it changes at once, each an id or by its `id`. */
  each?: [arg: string, kind: RecordKind];
  becomes?: [arg: string, what: Becomes];
  /** The people it adds and takes off, when it does not name them all in `becomes`. */
  changes?: [added: string, removed: string];
  /**
   * What it takes to read the data the call writes, over and above opening
   * the record it writes it to; `anyone` for what everybody in the workspace
   * sees. Left out when opening the record is all it takes, and then a call
   * that names no record is withheld.
   */
  needs?: Permission | 'anyone' | 'rates' | 'budget' | 'team' | 'expense';
}

/** A project's rates, as GET /time/rates has it: `time.read_all`, or its own admin. `project` is its id or key. */
async function mayReadRates(actor: Actor, project: string): Promise<boolean> {
  if (may(actor, 'time.read_all')) return true;
  const [p] = await getDb().db.select({ id: projects.id }).from(projects).where(and(isNull(projects.deletedAt), sql`(${projects.id} = ${project} or upper(${projects.key}) = upper(${project}))`)).limit(1);
  return !!p && assertProject(actor, p.id, 'admin').then(() => true, () => false);
}

/** A project's budget in money, or a quote it is made from: hours alone are for whoever may open the project. */
function hasMoney(args: Args): boolean {
  const budget = args.budget as { amount?: unknown } | null | undefined;
  return args.quoteId != null || budget?.amount != null || args.amount != null;
}

async function mayReadWritten(actor: Actor, shape: Shape, args: Args): Promise<boolean> {
  if (!shape.needs || shape.needs === 'anyone') return true;
  if (shape.needs === 'team') return !isGuest(actor);
  // One filed as payroll names a person and what they are paid.
  if (shape.needs === 'expense') return may(actor, 'finance.read') && (seesPayroll(actor) || !str(args.category) || !(await isPayrollCategory(str(args.category))));
  if (shape.needs === 'budget') return may(actor, 'projects.read') && (!hasMoney(args) || may(actor, 'finance.read'));
  return shape.needs === 'rates' ? mayReadRates(actor, str(args.project)) : may(actor, shape.needs);
}

/**
 * How each tool's arguments read. Every tool that is not a read has an entry
 * (the type says so), so a new one is not left as a bare name.
 */
const SHAPES: Record<McpWriteToolName, Shape> = {
  create_custom_field: { names: 'label', needs: 'anyone' }, update_custom_field: { names: 'label', needs: 'anyone' },
  create_project: { names: 'name', on: [['dealId', 'deal'], ['companyId', 'company']], needs: 'budget' }, update_project: { on: [['project', 'project']] },
  set_project_rate: { on: [['project', 'project']], needs: 'rates' }, set_person_rate: { on: [['project', 'project']], needs: 'rates' }, apply_rate_to_unbilled_time: { on: [['project', 'project']], needs: 'rates' },
  set_project_budget: { on: [['project', 'project']], needs: 'budget' }, remove_project_budget: { on: [['project', 'project']] },
  set_scope: { on: [['projectId', 'project'], ['quoteId', 'quote']] },
  create_client_request: { on: [['projectId', 'project'], ['taskId', 'task']], needs: 'team' }, set_request_verdict: { on: [['requestId', 'clientRequest']] },
  set_client_note: { on: [['project', 'project']] },
  pin_project: { on: [['project', 'project']] }, update_code_review_settings: { on: [['projectId', 'project']] },
  send_review_to_author: { on: [['reviewId', 'review']] },
  request_pull_request_review: { on: [['pullRequestId', 'pullRequest'], ['url', 'pullRequest'], ['projectId', 'project']] },
  create_workflow_status: { names: 'name', on: [['project', 'project']] }, update_workflow_status: { on: [['project', 'project']], becomes: ['name', 'text'] },
  delete_workflow_status: { on: [['project', 'project']] },
  create_milestone: { names: 'name', on: [['project', 'project']] }, update_milestone: { on: [['milestoneId', 'milestone']], becomes: ['name', 'text'] },
  create_cycle: { names: 'name', on: [['project', 'project']] }, complete_cycle: { on: [['cycleId', 'cycle']] },
  add_project_resource: { on: [['project', 'project']] }, update_project_link: { on: [['resourceId', 'resource']] }, remove_project_resource: { on: [['resourceId', 'resource']] },
  create_task: { names: 'title', on: [['projectId', 'project']] }, update_task: { on: [['taskId', 'task']], becomes: ['status', 'text'] },
  upsert_task: { names: 'title', on: [['project', 'project']] }, update_task_status: { on: [['taskId', 'task']], becomes: ['statusId', 'status'] },
  assign_task: { on: [['taskId', 'task']], becomes: ['assigneeIds', 'people'], changes: ['addAssigneeIds', 'removeAssigneeIds'] }, add_task_link: { on: [['taskId', 'task']], becomes: ['url', 'text'] },
  comment_on_task: { on: [['taskId', 'task']] }, ask_for_input: { on: [['task', 'task']] }, log_time: { on: [['taskId', 'task']], needs: 'time.read_all' },
  upload_attachment: { names: 'filename' }, rename_attachment: { names: 'filename' },
  create_company: { names: 'name', needs: 'crm.read' }, update_company: { on: [['companyId', 'company']] },
  set_client_portal: { on: [['companyId', 'company']], needs: 'finance.read' }, renew_client_portal_link: { on: [['companyId', 'company']], needs: 'finance.read' },
  create_contact: { names: 'firstName', on: [['companyId', 'company']] }, update_contact: { on: [['contactId', 'contact']] },
  create_note: { on: [['dealId', 'deal'], ['leadId', 'lead'], ['contactId', 'contact'], ['companyId', 'company']] }, update_note: { on: [['noteId', 'note']] },
  create_lead: { names: 'title', on: [['companyId', 'company']] }, update_lead: { on: [['leadId', 'lead']], becomes: ['status', 'text'] }, convert_lead: { on: [['leadId', 'lead']], needs: 'deals.read' },
  create_deal: { names: 'title', on: [['companyId', 'company']], needs: 'deals.read' }, update_deal: { on: [['dealId', 'deal']] }, move_deal: { on: [['dealId', 'deal']], becomes: ['stageId', 'dealStage'] },
  schedule_sales_activity: { on: [['dealId', 'deal'], ['leadId', 'lead']] }, update_sales_activity: { on: [['activityId', 'activity']] }, complete_sales_activity: { on: [['activityId', 'activity']] }, cancel_sales_activity: { on: [['activityId', 'activity']] },
  save_sales_message_template: { names: 'name', needs: 'crm.read' }, save_sales_sequence: { names: 'name', needs: 'crm.read' }, manage_sales_sequence: { on: [['dealId', 'deal'], ['leadId', 'lead'], ['contactId', 'contact']], needs: 'crm.read' },
  create_kb_page: { names: 'title', on: [['spaceId', 'space']] }, update_kb_page: { on: [['pageId', 'page']] },
  create_invoice_from_time: { on: [['companyId', 'company']], needs: 'finance.read' }, create_invoice_from_project: { on: [['projectId', 'project']], needs: 'finance.read' },
  create_invoice: { on: [['companyId', 'company']], needs: 'finance.read' }, update_invoice: { on: [['invoiceId', 'invoice']] }, duplicate_invoice: { on: [['invoiceId', 'invoice']] },
  cancel_invoice: { on: [['invoiceId', 'invoice']] }, delete_invoice: { on: [['invoiceId', 'invoice']] },
  send_invoice: { on: [['invoiceId', 'invoice']] }, mark_invoice_sent: { on: [['invoiceId', 'invoice']] }, record_payment: { on: [['invoiceId', 'invoice']] },
  // The address a letter goes to is shown to those who may send it.
  send_invoice_reminder: { on: [['invoiceId', 'invoice']], needs: 'finance.send' },
  update_payment: { on: [['paymentId', 'payment']] }, delete_payment: { on: [['paymentId', 'payment']] },
  create_credit_note: { on: [['invoiceId', 'invoice']] }, delete_credit_note: { on: [['creditNoteId', 'creditNote']] },
  create_quote: { on: [['companyId', 'company']], needs: 'finance.read' }, update_quote: { on: [['quoteId', 'quote']] }, send_quote: { on: [['quoteId', 'quote']], needs: 'finance.send' },
  create_change_order: { on: [['project', 'project']], needs: 'finance.read' },
  mark_quote_sent: { on: [['quoteId', 'quote']] }, mark_quote_accepted: { on: [['quoteId', 'quote']] }, convert_quote_to_invoice: { on: [['quoteId', 'quote']] }, delete_quote: { on: [['quoteId', 'quote']] },
  create_recurring_invoice: { on: [['companyId', 'company']], needs: 'finance.read' }, update_recurring_invoice: { on: [['recurringInvoiceId', 'recurringInvoice']] },
  delete_recurring_invoice: { on: [['recurringInvoiceId', 'recurringInvoice']] },
  create_expense: { names: 'description', on: [['project', 'project']], needs: 'expense' }, update_expense: { on: [['expenseId', 'expense']], needs: 'expense' }, delete_expense: { on: [['expenseId', 'expense']] },
  create_expense_category: { names: 'name', needs: 'finance.read' }, set_document_numbering: { needs: 'finance.settings' },
  set_reminder_rule: { on: [['ruleId', 'reminderRule']], needs: 'finance.settings' }, delete_reminder_rule: { on: [['ruleId', 'reminderRule']] },
  request_leave: { needs: 'people.read' }, approve_leave: { needs: 'people.read' }, create_job_opening: { names: 'title', needs: 'people.recruit' }, move_applicant: { on: [['applicantId', 'applicant']], becomes: ['stageId', 'applicantStage'] },
  create_brand: { names: 'name', on: [['project', 'project']], needs: 'projects.read' }, update_brand: { on: [['brand', 'brand']] }, delete_brand: { on: [['brand', 'brand']] },
  create_network: { names: 'name', needs: 'projects.read' }, update_network: { names: 'name', needs: 'projects.read' }, add_brand_account: { names: 'handle', on: [['brand', 'brand']] },
  update_brand_account: { on: [['brand', 'brand'], ['account', 'account']] }, set_rubrics: { on: [['brand', 'brand']] },
  create_content: { names: 'topic', on: [['brand', 'brand'], ['account', 'account']] }, update_content: { on: [['id', 'content']] }, upsert_content: { names: 'topic', on: [['brand', 'brand'], ['account', 'account']] },
  submit_for_review: { on: [['id', 'content']] }, approve_content: { each: ['items', 'content'] }, return_content: { on: [['id', 'content']] }, mark_published: { on: [['id', 'content']] },
  duplicate_content: { on: [['id', 'content']] }, pause_content: { on: [['id', 'content']] }, comment_on_content: { on: [['id', 'content']] }, delete_content: { on: [['id', 'content']] },
  create_idea: { names: 'topic', on: [['brand', 'brand']] }, update_idea: { on: [['id', 'idea']] }, delete_idea: { on: [['id', 'idea']] }, idea_to_content: { on: [['id', 'idea']] },
  link_content_to_lead: { on: [['id', 'content']], needs: 'crm.read' }, log_lead_reply: { on: [['leadId', 'lead']] },
  upload_asset: { names: 'filename', on: [['asset', 'asset'], ['brand', 'brand']] }, update_asset: { on: [['id', 'asset']] }, reject_asset_version: { on: [['assetVersionId', 'assetVersion']] }, delete_asset: { on: [['id', 'asset']] },
  connect_channel: { on: [['brand', 'brand'], ['account', 'account']] }, disconnect_channel: { on: [['brand', 'brand'], ['account', 'account']] }, publish_content_now: { on: [['id', 'content']] }, settle_content_delivery: { on: [['id', 'content']] },
  create_review_link: { each: ['publications', 'content'] }, revoke_review_link: { needs: 'projects.read' },
  attach_asset_to_content: { on: [['id', 'content']] }, detach_asset_from_content: { on: [['id', 'content']] },
  edit_suggestion: { on: [['suggestionId', 'suggestion']] }, accept_suggestion: { on: [['suggestionId', 'suggestion']] }, snooze_suggestion: { on: [['suggestionId', 'suggestion']] },
  dismiss_suggestion: { on: [['suggestionId', 'suggestion']] }, reopen_suggestion: { on: [['suggestionId', 'suggestion']] }, update_suggestion_settings: { needs: 'anyone' },
  create_skill: { names: 'name', needs: 'anyone' }, update_skill: { on: [['skillId', 'skill']] }, delete_skill: { on: [['skillId', 'skill']] },
  create_automation: { names: 'name', needs: 'agents.manage' }, update_automation: { on: [['automationId', 'automation']] }, delete_automation: { on: [['automationId', 'automation']] },
  run_automation: { on: [['automationId', 'automation']] }, try_automation: { on: [['automationId', 'automation']], needs: 'agents.manage' }, stop_automation_trial: { needs: 'agents.manage' },
};

const TEXT_ARGS = ['text', 'question', 'body', 'description', 'instruction', 'note', 'reason', 'message', 'instructions', 'notes', 'subject'];
const EXCERPT = 400;

/** The start of what the call would write, whichever argument carries it. */
function textOf(args: Args): string | null {
  const parts = Array.isArray(args.parts) ? (args.parts as { body?: unknown }[]).map((p) => str(p?.body)).filter(Boolean).join('\n\n') : '';
  const text = TEXT_ARGS.map((k) => str(args[k])).find(Boolean) ?? parts;
  return text ? (text.length > EXCERPT ? `${text.slice(0, EXCERPT)}…` : text) : null;
}

async function namesOf(value: unknown): Promise<string[]> {
  const ids = (Array.isArray(value) ? value : []).filter((v): v is string => typeof v === 'string');
  if (!ids.length) return [];
  return (await getDb().db.select({ name: users.name }).from(users).where(inArray(users.id, ids))).map((u) => u.name);
}

/** "+Olena, −Marko": whom the call adds and whom it takes off. */
async function changeOf([added, removed]: [string, string], args: Args): Promise<string | null> {
  const [on, off] = [await namesOf(args[added]), await namesOf(args[removed])];
  return [...on.map((n) => `+${n}`), ...off.map((n) => `−${n}`)].join(', ') || null;
}

async function becomesOf(what: Becomes, value: unknown): Promise<string | null> {
  const { db } = getDb();
  const id = str(value);
  if (what === 'people') return (await namesOf(value)).join(', ') || null;
  if (!id || what === 'text') return id || null;
  const table = what === 'status' ? taskStatuses : what === 'dealStage' ? dealStages : applicantStages;
  const [row] = await db.select({ name: table.name }).from(table).where(eq(table.id, id));
  return row?.name ?? null;
}

/** The record a call is about, for this reader: null when it names none. */
async function recordOf(actor: Actor, shape: Shape, args: Args, scope: ReaderScope, made: Map<string, ProposalTarget>): Promise<ProposalTarget | null> {
  const find = async (kind: RecordKind, value: string) => made.get(value) ?? describeRecord(actor, kind, value, scope);
  if (shape.each) {
    const [arg, kind] = shape.each;
    const all = await Promise.all((Array.isArray(args[arg]) ? args[arg] as ({ id?: unknown } | string)[] : []).map((x) => find(kind, str(typeof x === 'string' ? x : x?.id))));
    // One the reader cannot open closes the whole call.
    if (!all.length || all.some((t) => t.label === null)) return HIDDEN;
    return { label: all.map((t) => t.label).join(', '), context: null, link: all.length === 1 ? all[0]!.link : null };
  }
  const given = (shape.on ?? []).find(([arg]) => str(args[arg]));
  if (given) return find(given[1], str(args[given[0]]));
  // A file goes to the record its two arguments name.
  if (str(args.entityId)) return Object.hasOwn(RECORDS, str(args.entityType)) ? find(str(args.entityType) as RecordKind, str(args.entityId)) : HIDDEN;
  return null;
}

/**
 * The calls in order, each as `actor` may read it. `own`: the run acted as
 * the reader themselves, so nothing it was called with is news to them.
 */
export async function describeCalls(actor: Actor, rows: CallRow[], own: boolean): Promise<DryRunCallView[]> {
  const scope = readerScope(actor);
  /** What each earlier call would have made, by the placeholder that stands for it. */
  const made = new Map<string, ProposalTarget>();
  const out: DryRunCallView[] = [];
  for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
    const args = (row.arguments as Args) ?? {};
    const shape = row.connector ? undefined : (SHAPES as Record<string, Shape | undefined>)[row.tool];
    const on = shape ? await recordOf(actor, shape, args, scope, made) : null;
    const missing = on !== null && on.label === null;
    // A connector is the agent's own to use, and its managers' to give it: its calls are theirs to read.
    const mayRead = row.connector !== null || (!!shape && !missing && (on !== null || !!shape.needs) && await mayReadWritten(actor, shape, args));
    const withheld = !own && !mayRead;
    const named = shape?.names && !withheld ? str(args[shape.names]) : '';
    const text = withheld ? null : textOf(args);
    // One without a name is known by its number in the list; one withheld stays so for the calls that build on it.
    made.set(`dry-run-${row.seq}`, withheld ? HIDDEN : { label: named || `#${row.seq}`, context: named ? on?.label ?? null : null, link: null });
    out.push({
      id: row.id, seq: row.seq, tool: row.tool, connector: row.connector, approval: row.approval as McpCallApproval, ...(!row.connector && runMayNot(row.tool) ? { refused: true as const } : {}),
      target: withheld ? HIDDEN : named ? { label: named, context: on?.label ?? null, link: on?.link ?? null } : on,
      becomes: withheld || missing ? null
        : (shape?.becomes && await becomesOf(shape.becomes[1], args[shape.becomes[0]])) || (shape?.changes && await changeOf(shape.changes, args)) || null,
      text: text === named ? null : text,
      arguments: withheld ? null : args,
    });
  }
  return out;
}

/** Which record an event is about, for a list a person picks one from. */
const EVENT_RECORDS: Record<string, RecordKind> = { task: 'task', project: 'project', lead: 'lead', deal: 'deal', quote: 'quote', invoice: 'invoice', content_item: 'content' };

export async function describeEventRecord(actor: Actor, ev: { aggregateType: string; aggregateId: string; payload: Record<string, unknown> }, scope: ReaderScope): Promise<string | null> {
  // A comment is known by its task, a payment by its invoice, a pull request by its number.
  const kind = EVENT_RECORDS[ev.aggregateType];
  const [k, id]: [RecordKind | undefined, string] = kind ? [kind, ev.aggregateId]
    : str(ev.payload.taskId) ? ['task', str(ev.payload.taskId)]
      : str(ev.payload.invoiceId) ? ['invoice', str(ev.payload.invoiceId)] : [undefined, ''];
  const label = k ? (await describeRecord(actor, k, id, scope)).label : null;
  return label ?? (str(ev.payload.ref) || (ev.payload.number != null ? `#${String(ev.payload.number)}` : null));
}
