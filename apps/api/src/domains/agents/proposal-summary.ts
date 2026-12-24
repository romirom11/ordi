/**
 * What a proposal reads as, for one reader (plan 2026-11-28-001, R3): the
 * tool's MCP_TOOLS title plus the names of the records its arguments point
 * at – "Email an invoice to the client: INV-0042 – Acme" – never raw ids.
 *
 * Nothing of it is stored. Each reader gets the names resolved under their
 * own access, now: a private project, a page in a closed space, an invoice
 * without finance.read reads as "a record you cannot open", and the
 * arguments (which carry the new name, the new body) are withheld with it.
 * The person a proposal waits on may not see everything the agent saw.
 */
import { getDb, schema, eq, and, isNull, sql } from '@ordi/db';
import { MCP_TOOLS, canSeePage, changedRecurringLines, computeDocumentTotals, documentMoney, contentAssetPath, contentBrandPath, contentIdeaPath, contentItemPath, findTaxRate, projectBudgetPath, quotePath, reminderDay, type McpToolMeta, type RecurringLine } from '@ordi/shared';
import type { Actor } from '../../context';
import { accessibleProjectIds, accessibleSpaceIds, editableSpaceIds } from '../../core/access';
import { userCanSeeContentItem } from '../content/access';
import { itemLabel } from '../content/items';
import { withoutPayroll } from '../finance/payroll';
import { findRecurring } from '../finance/recurring-rules';
import { resumeDate } from '../finance/schedule';
import { getSuggestion } from '../suggestions/service';
import { getSkill } from '../assistant/skills';
import { automationTarget } from '../automations/proposals';

const { projects, tasks, taskStatuses, projectResources, attachments, notes, companies, leads, deals, kbPages, kbSpaces, invoices, quotes, expenses, contentBrands, contentIdeas, contentAssets, reminderRules } = schema;

/** What a reader who may not open the record sees in its place. */
export const HIDDEN_RECORD = 'a record you cannot open';

export interface ProposalTarget {
  /** The record's name, or null when the reader may not open it. */
  label: string | null;
  /** Where it lives: the project, the space, the client. Null when hidden or none. */
  context: string | null;
  /** The app path that opens it, for a reader who may. */
  link: string | null;
}

export interface ProposalDescription {
  title: string;
  target: ProposalTarget;
  summary: string;
  /** False when the reader may not open the record: its arguments are withheld too. */
  visible: boolean;
}

type Args = Record<string, unknown>;

/**
 * What one reader reaches, read once per request however many cards and
 * records it names: the projects, spaces and editable spaces, each loaded on
 * first use.
 */
export interface ReaderScope {
  projectIds(): Promise<Set<string>>;
  spaceIds(): Promise<Set<string>>;
  editorSpaceIds(): Promise<Set<string>>;
}

export function readerScope(actor: Actor): ReaderScope {
  const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };
  return {
    projectIds: once(async () => new Set(await accessibleProjectIds(actor))),
    spaceIds: once(async () => new Set(await accessibleSpaceIds(actor))),
    editorSpaceIds: once(async () => new Set(await editableSpaceIds(actor))),
  };
}

type Resolver = (actor: Actor, args: Args, scope: ReaderScope, targetId: string | null) => Promise<ProposalTarget>;

const hidden: ProposalTarget = { label: null, context: null, link: null };
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

async function visibleProject(scope: ReaderScope, idOrKey: string) {
  if (!idOrKey) return null;
  const { db } = getDb();
  const [row] = await db.select({ id: projects.id, name: projects.name, key: projects.key }).from(projects)
    .where(and(isNull(projects.deletedAt), sql`(${projects.id} = ${idOrKey} or upper(${projects.key}) = upper(${idOrKey}))`))
    .limit(1);
  if (!row) return null;
  return (await scope.projectIds()).has(row.id) ? row : null;
}

const projectTarget = (p: { id: string; name: string }): ProposalTarget => ({ label: p.name, context: null, link: `/projects/${p.id}` });

/**
 * A publication a proposal would change, for a reader who may read it as a
 * draft. A guest of the project is not one, even on a publication they see
 * in review: the proposal's arguments are text nobody has submitted for
 * review yet, so it reads as hidden to them, as a brand card change does.
 */
async function contentTarget(actor: Actor, itemId: string): Promise<ProposalTarget> {
  if (!actor.access.permissions.has('projects.read')) return hidden;
  if (!itemId || !(await userCanSeeContentItem(actor.userId, itemId))) return hidden;
  const label = await itemLabel(itemId);
  if (!label) return hidden;
  return { label: label.title || 'Untitled publication', context: label.ref, link: contentItemPath(itemId) };
}

const RESOLVERS: Record<string, Resolver> = {
  update_project: async (_actor, args, scope) => {
    const p = await visibleProject(scope, str(args.project));
    return p ? projectTarget(p) : hidden;
  },

  delete_workflow_status: async (_actor, args, scope) => {
    const p = await visibleProject(scope, str(args.project));
    if (!p) return hidden;
    const wanted = str(args.status);
    const { db } = getDb();
    const [status] = await db.select({ name: taskStatuses.name }).from(taskStatuses)
      .where(and(eq(taskStatuses.projectId, p.id), sql`(${taskStatuses.id} = ${wanted} or lower(${taskStatuses.name}) = lower(${wanted}))`))
      .limit(1);
    return { label: status?.name ?? wanted, context: p.name, link: `/projects/${p.id}` };
  },

  remove_project_resource: async (_actor, args, scope) => {
    const { db } = getDb();
    const [r] = await db.select({ projectId: projectResources.projectId, kind: projectResources.kind, label: projectResources.label, url: projectResources.url, filename: attachments.filename })
      .from(projectResources).leftJoin(attachments, eq(attachments.id, projectResources.attachmentId))
      .where(eq(projectResources.id, str(args.resourceId)));
    if (!r) return hidden;
    const p = await visibleProject(scope, r.projectId);
    if (!p) return hidden;
    return { label: r.label || r.filename || r.url || r.kind, context: p.name, link: `/projects/${p.id}` };
  },

  update_task: async (_actor, args, scope) => {
    const ref = str(args.taskId);
    const { db } = getDb();
    const m = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(ref);
    const [t] = await db.select({ id: tasks.id, projectId: tasks.projectId, number: tasks.number, title: tasks.title, key: projects.key, projectName: projects.name })
      .from(tasks).innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(isNull(tasks.deletedAt), m
        ? sql`upper(${projects.key}) = upper(${m[1]!}) and ${tasks.number} = ${Number(m[2])} and ${projects.deletedAt} is null`
        : eq(tasks.id, ref)))
      .limit(1);
    if (!t || !(await scope.projectIds()).has(t.projectId)) return hidden;
    return { label: `${t.key}-${t.number} ${t.title}`, context: t.projectName, link: `/projects/${t.projectId}/tasks/${t.id}` };
  },

  // The task its key named when it was proposed (the proposal's target),
  // not a fresh lookup: a key that has moved since is approval's concern.
  upsert_task: async (_actor, _args, scope, targetId) => {
    if (!targetId) return hidden;
    const { db } = getDb();
    const [t] = await db.select({ id: tasks.id, projectId: tasks.projectId, number: tasks.number, title: tasks.title, key: projects.key, projectName: projects.name })
      .from(tasks).innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, targetId), isNull(tasks.deletedAt)));
    if (!t || !(await scope.projectIds()).has(t.projectId)) return hidden;
    return { label: `${t.key}-${t.number} ${t.title}`, context: t.projectName, link: `/projects/${t.projectId}/tasks/${t.id}` };
  },

  update_note: async (actor, args) => {
    if (!actor.access.permissions.has('crm.read')) return hidden;
    const { db } = getDb();
    const [n] = await db.select({ company: companies.name, companyId: companies.id, lead: leads.title, deal: deals.title })
      .from(notes)
      .leftJoin(companies, eq(companies.id, notes.companyId))
      .leftJoin(leads, eq(leads.id, notes.leadId))
      .leftJoin(deals, eq(deals.id, notes.dealId))
      .where(and(eq(notes.id, str(args.noteId)), isNull(notes.deletedAt)));
    if (!n) return hidden;
    const label = n.company ?? n.deal ?? n.lead;
    return label ? { label, context: null, link: n.companyId ? `/companies/${n.companyId}` : null } : hidden;
  },

  update_kb_page: async (actor, args, scope) => {
    const { db } = getDb();
    const [pg] = await db.select({ id: kbPages.id, title: kbPages.title, spaceId: kbPages.spaceId, published: kbPages.published, visibility: kbPages.visibility, createdBy: kbPages.createdBy, space: kbSpaces.name })
      .from(kbPages).innerJoin(kbSpaces, eq(kbSpaces.id, kbPages.spaceId))
      .where(and(eq(kbPages.id, str(args.pageId)), isNull(kbPages.deletedAt)));
    if (!pg || !(await scope.spaceIds()).has(pg.spaceId)) return hidden;
    if (!canSeePage(pg, actor.userId, (await scope.editorSpaceIds()).has(pg.spaceId))) return hidden;
    return { label: pg.title, context: pg.space, link: `/kb/${pg.spaceId}/${pg.id}` };
  },

  // The brand by the id the proposal carries: delete_brand resolves the
  // name it was given with the proposer's access before it proposes
  // (packages/mcp/src/content-brands.ts), and the approved call deletes that
  // id. A guest of the project is not told which brand.
  delete_brand: async (actor, args, scope) => {
    if (!actor.access.permissions.has('projects.read')) return hidden;
    const id = str(args.brand);
    if (!id) return hidden;
    const { db } = getDb();
    const [b] = await db.select({ id: contentBrands.id, name: contentBrands.name, projectId: contentBrands.projectId, project: projects.name })
      .from(contentBrands).innerJoin(projects, eq(projects.id, contentBrands.projectId))
      .where(and(eq(contentBrands.id, id), isNull(contentBrands.deletedAt), isNull(projects.deletedAt)));
    if (!b || !(await scope.projectIds()).has(b.projectId)) return hidden;
    return { label: b.name, context: b.project, link: contentBrandPath(b.id) };
  },
  delete_content: async (actor, args) => contentTarget(actor, str(args.id)),
  // An idea or a media asset, by its brand's project: the team's working
  // material, which a guest of the project never sees.
  delete_idea: async (actor, args, scope) => {
    if (!actor.access.permissions.has('projects.read')) return hidden;
    const { db } = getDb();
    const [i] = await db.select({ id: contentIdeas.id, topic: contentIdeas.topic, projectId: contentBrands.projectId, brand: contentBrands.name })
      .from(contentIdeas).innerJoin(contentBrands, eq(contentBrands.id, contentIdeas.brandId))
      .where(and(eq(contentIdeas.id, str(args.id)), isNull(contentIdeas.deletedAt), isNull(contentBrands.deletedAt)));
    if (!i || !(await scope.projectIds()).has(i.projectId)) return hidden;
    return { label: i.topic, context: i.brand, link: contentIdeaPath(i.id) };
  },
  delete_asset: async (actor, args, scope) => {
    if (!actor.access.permissions.has('projects.read')) return hidden;
    const { db } = getDb();
    const [a] = await db.select({ id: contentAssets.id, title: contentAssets.title, projectId: contentBrands.projectId, brand: contentBrands.name })
      .from(contentAssets).innerJoin(contentBrands, eq(contentBrands.id, contentAssets.brandId))
      .where(and(eq(contentAssets.id, str(args.id)), isNull(contentAssets.deletedAt), isNull(contentBrands.deletedAt)));
    if (!a || !(await scope.projectIds()).has(a.projectId)) return hidden;
    return { label: a.title, context: a.brand, link: contentAssetPath(a.id) };
  },

  // A publication, by the id update_content names or the one upsert_content's
  // key found when it was proposed. Never shown to a guest of the project:
  // the arguments carry new text that has not been submitted for review.
  update_content: async (actor, args) => contentTarget(actor, str(args.id)),
  upsert_content: async (actor, _args, _scope, targetId) => contentTarget(actor, targetId ?? ''),
  // What ordi then sends to a channel by itself (plan 2026-12-24-004, U5).
  publish_content_now: async (actor, args) => contentTarget(actor, str(args.id)),
  pause_content: async (actor, args) => contentTarget(actor, str(args.id)),
  approve_content: async (actor, args, _scope, targetId) => {
    const count = Array.isArray(args.items) ? args.items.length : 1;
    const first = await contentTarget(actor, targetId ?? '');
    return first.label && count > 1 ? { ...first, label: `${first.label} (+${count - 1})` } : first;
  },
  // A media change on an approved publication (U6), by the id it names.
  attach_asset_to_content: async (actor, args) => contentTarget(actor, str(args.id)),
  detach_asset_from_content: async (actor, args) => contentTarget(actor, str(args.id)),

  renew_client_portal_link: async (actor, args) => {
    if (!actor.access.permissions.has('crm.read')) return hidden;
    const { db } = getDb();
    const [c] = await db.select({ id: companies.id, name: companies.name })
      .from(companies).where(and(eq(companies.id, str(args.companyId)), isNull(companies.deletedAt)));
    return c ? { label: c.name, context: null, link: `/companies/${c.id}` } : hidden;
  },

  send_invoice: async (actor, args) => invoiceTarget(actor, str(args.invoiceId)),
  mark_invoice_sent: async (actor, args) => invoiceTarget(actor, str(args.invoiceId)),
  // What leaves cannot be recalled: who it goes to and how much it asks for, as the call has them. The send refuses any other.
  send_invoice_reminder: async (actor, args) => {
    const target = await invoiceTarget(actor, str(args.invoiceId));
    if (target.label === null) return target;
    const [inv] = await getDb().db.select({ currency: invoices.currency }).from(invoices).where(eq(invoices.id, str(args.invoiceId)));
    const owed = typeof args.expectedOwed === 'number' ? documentMoney(args.expectedOwed, inv?.currency, 'en') : null;
    return { ...target, label: [target.label, owed, str(args.expectedTo) || null].filter(Boolean).join(', ') };
  },

  // A suggestion is one person's: anybody else who reads the proposal sees a hidden record.
  accept_suggestion: async (actor, args) => {
    const s = await getSuggestion(actor, str(args.suggestionId)).catch(() => null);
    if (!s) return hidden;
    // An email's first line says who it goes to: the title does not.
    const action = s.actions.find((a) => a.id === str(args.action)) ?? s.actions.find((a) => a.tool);
    const preview = action?.preview?.kind === 'text' ? action.preview.text.split('\n')[0]! : null;
    return { label: s.title, context: [s.reasons[0]?.text, preview].filter(Boolean).join(' · ') || null, link: '/inbox' };
  },
  // The Expenses list shows the same to every finance reader, less payroll; its project may be closed to them and is not named.
  delete_expense: async (actor, args) => {
    if (!actor.access.permissions.has('finance.read')) return hidden;
    const { db } = getDb();
    const [e] = await db.select().from(expenses).where(and(eq(expenses.id, str(args.expenseId)), isNull(expenses.deletedAt), withoutPayroll(actor, 'expense', expenses.id)));
    return e ? { label: e.description || 'Expense', context: `${e.amount} ${e.currency}, ${e.date}`, link: '/finance' } : hidden;
  },
  // Opens on the project settings, where the rates and the hours they would price are.
  apply_rate_to_unbilled_time: async (_actor, args, scope) => {
    const p = await visibleProject(scope, str(args.project));
    return p ? { ...projectTarget(p), link: `/projects/${p.id}?section=settings` } : hidden;
  },
  remove_project_budget: async (_actor, args, scope) => {
    const p = await visibleProject(scope, str(args.project));
    return p ? { ...projectTarget(p), link: projectBudgetPath(p.id) } : hidden;
  },
  cancel_invoice: async (actor, args) => invoiceTarget(actor, str(args.invoiceId)),
  delete_invoice: async (actor, args) => invoiceTarget(actor, str(args.invoiceId)),
  create_credit_note: async (actor, args) => invoiceTarget(actor, str(args.invoiceId)),
  delete_credit_note: async (actor, args) => settlementTarget(actor, schema.creditNotes, str(args.creditNoteId)),
  delete_payment: async (actor, args) => settlementTarget(actor, schema.payments, str(args.paymentId)),
  send_quote: async (actor, args) => quoteTarget(actor, str(args.quoteId), { mailTo: str(args.to) }),
  mark_quote_sent: async (actor, args) => quoteTarget(actor, str(args.quoteId)),
  mark_quote_accepted: async (actor, args) => quoteTarget(actor, str(args.quoteId)),
  convert_quote_to_invoice: async (actor, args) => quoteTarget(actor, str(args.quoteId)),
  delete_quote: async (actor, args) => quoteTarget(actor, str(args.quoteId)),
  create_recurring_invoice: async (actor, args) => {
    if (!actor.access.permissions.has('finance.read')) return hidden;
    const { db } = getDb();
    const [c] = await db.select({ id: companies.id, name: companies.name, billingEmail: companies.billingEmail })
      .from(companies).where(and(eq(companies.id, str(args.companyId)), isNull(companies.deletedAt)));
    if (!c) return hidden;
    const made = await changedRule({ currency: '', frequency: '', nextIssueDate: '', status: 'active', autoSend: false, itemsTemplate: [] }, args);
    return { label: c.name, context: ruleParts(made, c.billingEmail).join(', '), link: `/companies/${c.id}` };
  },
  // What the rule becomes, next to what it is: that is what gets approved.
  update_recurring_invoice: async (actor, args) => recurringTarget(actor, str(args.recurringInvoiceId), args),
  delete_recurring_invoice: async (actor, args) => recurringTarget(actor, str(args.recurringInvoiceId)),
  set_reminder_rule: async (actor, args) => reminderTarget(actor, str(args.ruleId), args),
  delete_reminder_rule: async (actor, args) => reminderTarget(actor, str(args.ruleId)),

  // Private until its person says otherwise: only who decides reads it (DECIDER_ONLY).
  create_skill: async (_actor, args) => ({ label: str(args.name) || 'Skill', context: null, link: null }),
  update_skill: async (actor, args) => skillTarget(actor, str(args.skillId)),
  delete_skill: async (actor, args) => skillTarget(actor, str(args.skillId)),
  // What it is told to do and when is ProposalView.automation's to say.
  create_automation: async (_actor, args) => ({ label: str(args.name) || 'Automation', context: null, link: null }),
  update_automation: async (actor, args) => await automationTarget(actor, str(args.automationId)) ?? hidden,
  delete_automation: async (actor, args) => await automationTarget(actor, str(args.automationId)) ?? hidden,
};

/** A payment or a credit note reads as its invoice with the amount and day, so of several the approver knows which. */
async function settlementTarget(actor: Actor, table: typeof schema.payments | typeof schema.creditNotes, id: string): Promise<ProposalTarget> {
  if (!actor.access.permissions.has('finance.read')) return hidden;
  const { db } = getDb();
  const [row] = await db.select({ invoiceId: table.invoiceId, amount: table.amount, date: table.date, currency: invoices.currency })
    .from(table).innerJoin(invoices, eq(invoices.id, table.invoiceId)).where(eq(table.id, id));
  if (!row) return hidden;
  const invoice = await invoiceTarget(actor, row.invoiceId);
  if (!invoice.label) return invoice;
  return { ...invoice, label: `${invoice.label}, ${row.amount} ${row.currency}, ${row.date}` };
}

/** Tools whose arguments are nobody's business but the decider's: they name no record a reader could be checked against. */
const DECIDER_ONLY = new Set(['create_skill', 'create_automation']);

async function skillTarget(actor: Actor, id: string): Promise<ProposalTarget> {
  if (!actor.access.permissions.has('assistant.use') && !actor.access.permissions.has('agents.manage')) return hidden;
  const s = await getSkill(actor, id).catch(() => null);
  return s ? { label: s.name, context: s.mine ? null : s.owner.name, link: `/automations?skill=${s.id}` } : hidden;
}

async function invoiceTarget(actor: Actor, id: string): Promise<ProposalTarget> {
  if (!actor.access.permissions.has('finance.read')) return hidden;
  const { db } = getDb();
  const [inv] = await db.select({ id: invoices.id, number: invoices.number, company: companies.name })
    .from(invoices).leftJoin(companies, eq(companies.id, invoices.companyId))
    .where(eq(invoices.id, id));
  return inv ? { label: inv.number, context: inv.company ?? null, link: `/finance/invoices/${inv.id}` } : hidden;
}

/** The record of the kind `tool` changes, by the arguments that name it, as this reader may see it. */
export function resolveTarget(actor: Actor, tool: keyof typeof RESOLVERS, args: Args, scope: ReaderScope): Promise<ProposalTarget> {
  return RESOLVERS[tool]!(actor, args, scope, null);
}

/** With `mail`, the address it goes to comes first: the approver decides on that too, not only on the client's name. */
async function quoteTarget(actor: Actor, id: string, mail?: { mailTo: string }): Promise<ProposalTarget> {
  if (!actor.access.permissions.has('finance.read')) return hidden;
  const { db } = getDb();
  const [q] = await db.select({ id: quotes.id, number: quotes.number, company: companies.name, billingEmail: companies.billingEmail })
    .from(quotes).leftJoin(companies, eq(companies.id, quotes.companyId))
    .where(eq(quotes.id, id));
  if (!q) return hidden;
  const to = mail && (mail.mailTo || q.billingEmail);
  return { label: q.number, context: [to, q.company].filter(Boolean).join(' – ') || null, link: quotePath(q.id) };
}

export interface RuleState { currency: string; frequency: string; nextIssueDate: string; status: string; autoSend: boolean; itemsTemplate: RecurringLine[] }
/** `total` is null when the arguments name a tax rate that is not there: the call would fail. */
export type RuleReading = RuleState & { total: number | null };

/** The rule after the call, worked out the way the tool and the API do it. */
export async function changedRule(rule: RuleState, args: Args): Promise<RuleReading> {
  const rates = await getDb().db.select().from(schema.taxRates);
  const named = typeof args.taxRate === 'string' ? findTaxRate(rates, args.taxRate) : undefined;
  const items = Array.isArray(args.items) ? args.items as RecurringLine[] : undefined;
  const lines = args.taxRate && !named ? null
    : changedRecurringLines(rule.itemsTemplate, { items, taxRateId: named ? named.id : args.taxRate === null ? null : undefined });
  const percent = new Map(rates.map((r) => [r.id, Number(r.ratePercent)]));
  const frequency = str(args.frequency) || rule.frequency;
  const status = str(args.status) || rule.status;
  const date = str(args.nextIssueDate) || rule.nextIssueDate;
  return {
    currency: str(args.currency) || rule.currency, frequency, status,
    nextIssueDate: status === 'active' && rule.status !== 'active' && date === rule.nextIssueDate ? resumeDate(date, frequency) : date,
    autoSend: typeof args.autoSend === 'boolean' ? args.autoSend : rule.autoSend,
    itemsTemplate: lines ?? [],
    total: lines && computeDocumentTotals({ items: lines.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice, taxRatePercent: l.taxRateId ? percent.get(l.taxRateId) ?? 0 : 0 })) }).total,
  };
}

/** How much, how often, when next, and who gets the email. */
function ruleParts(rule: RuleReading, billingEmail: string | null): string[] {
  return [
    rule.total === null ? 'unknown tax rate' : `${rule.total.toFixed(2)} ${rule.currency}`,
    rule.frequency,
    rule.status === 'active' ? `next ${rule.nextIssueDate}` : rule.status,
    !rule.autoSend ? 'left as a draft' : billingEmail ? `emailed to ${billingEmail}` : 'to be emailed, but the client has no billing email',
  ];
}

async function recurringTarget(actor: Actor, id: string, args?: Args): Promise<ProposalTarget> {
  if (!actor.access.permissions.has('finance.read')) return hidden;
  const rule = await findRecurring(actor, id);
  if (!rule) return hidden;
  const state = { ...rule, itemsTemplate: rule.itemsTemplate as RecurringLine[] };
  const now = ruleParts(state, rule.billingEmail);
  const then = args ? ruleParts(await changedRule(state, args), rule.billingEmail) : now;
  return { label: rule.companyName, context: then.map((part, i) => (part === now[i] ? part : `${now[i]} → ${part}`)).join(', '), link: '/finance' };
}

/** The day a rule writes on and whether it is on; for a rule being changed, as it is and as it becomes. */
async function reminderTarget(actor: Actor, id: string, args: Args = {}): Promise<ProposalTarget> {
  if (!actor.access.permissions.has('finance.settings')) return hidden;
  const link = '/settings/finance';
  const day = typeof args.days === 'number' ? reminderDay(args.days) : null;
  if (!id) return day ? { label: day, context: null, link } : hidden;
  const [rule] = await getDb().db.select({ offsetDays: reminderRules.offsetDays, active: reminderRules.active }).from(reminderRules).where(eq(reminderRules.id, id));
  if (!rule) return hidden;
  const change = (from: string, to: string) => (from === to ? from : `${from} → ${to}`);
  const now = reminderDay(rule.offsetDays);
  const on = (active: boolean) => (active ? 'on' : 'off');
  return { label: change(now, day ?? now), context: change(on(rule.active), on(typeof args.active === 'boolean' ? args.active : rule.active)), link };
}

/** Tools with a resolver: every one that waits for approval has one (tested). */
export const SUMMARY_TOOLS = Object.keys(RESOLVERS);

export async function describeProposal(actor: Actor, tool: string, args: Args, scope: ReaderScope = readerScope(actor), targetId: string | null = null, decides = false): Promise<ProposalDescription> {
  const title = (MCP_TOOLS as Record<string, McpToolMeta>)[tool]?.title ?? tool;
  const resolve = RESOLVERS[tool];
  const target = resolve && (decides || !DECIDER_ONLY.has(tool)) ? await resolve(actor, args, scope, targetId) : hidden;
  const visible = target.label !== null;
  const summary = `${title}: ${target.label ?? HIDDEN_RECORD}${target.context ? ` – ${target.context}` : ''}`;
  return { title, target, summary, visible };
}
