/**
 * What a person needs to decide on a proposal without opening ordi (plan
 * 2026-12-24-006, KD8, R17): the description of proposal-summary.ts, and
 * beside it who gets what leaves the company, what is attached, how much, and
 * what a rewrite puts in the place of what is there.
 *
 * The facts carry no words: whoever shows them (domains/messengers) says them
 * in the person's language, and leaves the amounts out where they may not be.
 *
 * `fingerprint` stands for all of it and for the records behind it: an
 * invoice's lines, the client's address, the version of a text. What is about
 * to run is worked out again and compared, so a yes never covers something
 * else than what was shown.
 */
import { getDb, schema, eq, and, asc, inArray, isNull, sql } from '@ordi/db';
import { MCP_TOOLS, contentItemPath, isMoneyKey, type McpToolMeta } from '@ordi/shared';
import type { Actor } from '../../context';
import { sha256 } from '../../lib/crypto';
import { unratedHours } from '../time/rates';
import { quoteDocument, quoteSendPreview } from '../finance/quotes';
import { reminderPreview } from '../finance/payment-reminder';
import { isPayroll } from '../finance/payroll';
import { formatMoney, invoiceDocument, invoiceSendPreview } from '../finance/service';
import { findRecurring } from '../finance/recurring-rules';
import { itemLabels } from '../content/items';
import { userCanSeeContentItem } from '../content/access';
import { suggestionIfAccepted } from '../suggestions/service';
import { changedRule, describeProposal, type RuleReading, type RuleState } from './proposal-summary';
import { isUlid, redactPastedSecrets } from './pasted-secrets';

const {
  tasks, taskStatuses, projects, projectResources, projectRates, notes, kbPages, users, companies, invoices, invoiceItems, quotes, quoteItems, payments, creditNotes, expenses,
  recurringInvoices, reminderRules, contentItems, contentItemParts, contentItemAssets, contentAccounts, contentChannels, contentAssets, contentAssetVersions, contentBrands, contentIdeas, projectBudgets, assistantSkills,
} = schema;

type Args = Record<string, unknown>;

/** One rule for recurring invoices, in the parts a person decides on. */
export interface RuleFact { amount: string | null; frequency: string; next: string; status: string; autoSend: boolean }

/** `amount`: a figure, whatever its name: a custom field's. */
export interface SetField { field: string; label?: string; value: string | null; amount?: boolean }

export type ProposalFact =
  /** The address an email goes to. */
  | { kind: 'to'; value: string }
  /** The client has none, so nothing can be sent. */
  | { kind: 'no_address' }
  /** The channels ordi publishes to. */
  | { kind: 'channel'; value: string }
  | { kind: 'attached'; value: string }
  | { kind: 'amount'; value: string }
  /** The agent's own words in the email. */
  | { kind: 'subject'; value: string }
  | { kind: 'letter'; value: string }
  | { kind: 'reason'; value: string }
  /** The text that takes the place of the whole text there is; empty clears it. */
  | { kind: 'replaces'; what: 'text' | 'description'; value: string }
  | { kind: 'renames'; value: string }
  /** A skill's text, all of it: approving it counts as having read it. */
  | { kind: 'instruction'; value: string }
  /** The budget a project loses. `amount.value` null: there is one, which this person may not see. */
  | { kind: 'budget'; amount: { value: string | null; monthly: boolean } | null; hours: { value: number; monthly: boolean } | null }
  /** Other fields set by the same call. `value` null: set to something that has no short name. */
  | { kind: 'sets'; fields: SetField[] }
  /** The lines of a rule's invoices; `all`: they take the place of the ones there are. */
  | { kind: 'lines'; all: boolean; currency: string; lines: { description: string; quantity: number; price: number }[] }
  /** `becomesDefault`: the deleted status is the one new tasks get, and this one takes its place. */
  | { kind: 'moves_tasks'; count: number; to: string; becomesDefault: boolean }
  | { kind: 'rule'; now: RuleFact | null; then: RuleFact }
  | { kind: 'days'; now: number | null; then: number; active: boolean }
  /** Hours that get a rate, at which rates, and how many stay without one because nobody set any for them. */
  | { kind: 'hours'; value: number; left: number; rates: { rate: number; currency: string }[] }
  | { kind: 'withdraws_approval' }
  /**
   * What a publication says, and when it goes out: now, at a time, or null for
   * no time set. `channel`: where ordi posts it, or null when a person does.
   * `alone`: the only one, already named by the message.
   */
  | { kind: 'post'; title: string | null; link: string; channel: string | null; alone: boolean; text: string; at: string | null; media: number }
  | { kind: 'media'; value: string; instead?: string }
  | { kind: 'preview'; value: string };

export interface ProposalDetails {
  title: string;
  /** Null when the person may not open the record: they cannot decide on what they cannot read. */
  label: string | null;
  context: string | null;
  link: string | null;
  facts: ProposalFact[];
  /** It leaves the company, or makes ordi send something by itself: it is asked about twice. */
  outgoing: boolean;
  /** Who it goes to: an address or a channel. */
  recipient: string | null;
  /** What it does, when that is another tool's work: an accepted suggestion's. */
  tool: string;
  fingerprint: string;
}

/**
 * They reach nobody by themselves by their MCP hints, but wait for approval
 * only because ordi then publishes what they let through (KD7 of the content plan).
 */
const PUBLISHES = new Set(['approve_content', 'pause_content']);
export const leavesTheCompany = (tool: string): boolean => PUBLISHES.has(tool) || (MCP_TOOLS as Record<string, McpToolMeta>)[tool]?.openWorld === true;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Columns that move without changing what a person would decide on. */
const NOISE = new Set(['version', 'updatedAt', 'viewedAt', 'overdueAnnouncedAt', 'lockedBy', 'lockedAt', 'searchVector']);
const still = (row: Record<string, unknown> | undefined | null): Record<string, unknown> | null =>
  (row ? Object.fromEntries(Object.entries(row).filter(([key]) => !NOISE.has(key))) : null);

interface Read {
  facts: ProposalFact[];
  /** Everything the call rests on, as it is now: only its hash is kept. */
  state: unknown;
  recipient?: string | null;
  /** Instead of the description's own, which says in English what the facts say. */
  label?: string;
  context?: string | null;
  outgoing?: boolean;
  tool?: string;
  /** Said beside the call's own arguments: what leaving one out means. */
  unset?: Args;
  /** Not to be decided from a message: it rests on something this person may not read, or cannot be worked out. */
  hidden?: boolean;
}
type Reader = (actor: Actor, args: Args, targetId: string | null) => Promise<Read>;

/** The table's row by its id. */
async function rowOf(table: any, id: string): Promise<Record<string, any> | null> {
  if (!id) return null;
  const [row] = await getDb().db.select().from(table).where(eq(table.id, id));
  return (row as Record<string, any> | undefined) ?? null;
}

/** The fields a call sets beside its text, with the names of the people and statuses they point at. */
async function sets(args: Args, skip: string[]): Promise<ProposalFact[]> {
  const entries = Object.entries(args).filter(([key, v]) => v !== undefined && !skip.includes(key));
  if (!entries.length) return [];
  const ids = entries.flatMap(([, v]) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v).flat() : [v])).filter((v): v is string => typeof v === 'string' && isUlid(v));
  const { db } = getDb();
  const names = new Map(ids.length ? [
    ...await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)),
    ...await db.select({ id: taskStatuses.id, name: taskStatuses.name }).from(taskStatuses).where(inArray(taskStatuses.id, ids)),
  ].map((r) => [r.id, r.name]) : []);
  const one = (v: unknown): string | null => {
    if (typeof v === 'string') return isUlid(v) ? names.get(v) ?? null : v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    const url = (v as { url?: unknown } | null)?.url;
    return typeof url === 'string' ? url : null;
  };
  const said = (v: unknown): string | null => {
    if (v === null || v === '' || (Array.isArray(v) && !v.length)) return '';
    if (!Array.isArray(v)) return one(v);
    const all = v.map(one);
    return all.every((x) => x !== null) ? all.join(', ') : null;
  };
  return [{
    kind: 'sets',
    fields: entries.flatMap(([field, v]): SetField[] => {
      if (field !== 'customFields' || !v || typeof v !== 'object') return [{ field, value: said(v) }];
      return Object.entries(v).map(([key, own]) => ({ field, label: key, value: said(own), amount: typeof own === 'number' || isMoneyKey(key) }));
    }),
  }];
}

const replaces = (value: unknown, what: 'text' | 'description' = 'text'): ProposalFact[] => (value === undefined ? [] : [{ kind: 'replaces', what, value: str(value) }]);
const renames = (value: unknown): ProposalFact[] => (str(value) ? [{ kind: 'renames', value: str(value) }] : []);
const mailedTo = (address: string | null | undefined): ProposalFact => (address ? { kind: 'to', value: address } : { kind: 'no_address' });

async function taskRead(id: string, args: Args): Promise<Read> {
  return { facts: [...renames(args.title), ...replaces(args.text)], state: still(await rowOf(tasks, id)) };
}

/** Everything the client would read in an invoice, from the same data as its PDF. */
async function invoiceState(id: string) {
  const inv = await rowOf(invoices, id);
  if (!inv || inv.deletedAt) return null;
  const document = await invoiceDocument(inv as typeof invoices.$inferSelect);
  return { ...document, row: still(document.doc), doc: null, company: still(document.company) };
}
const invoiceAmount = (state: Awaited<ReturnType<typeof invoiceState>>): ProposalFact[] =>
  (state?.row ? [{ kind: 'amount', value: formatMoney(state.row.total as string, state.row.currency as string) }] : []);

const invoiceRead = async (id: string, facts: ProposalFact[] = []): Promise<Read> => {
  const state = await invoiceState(id);
  return { facts: facts.length ? facts : invoiceAmount(state), state };
};

async function quoteState(id: string) {
  const row = await rowOf(quotes, id);
  if (!row || row.deletedAt) return null;
  const document = await quoteDocument(row as typeof quotes.$inferSelect);
  return { ...document, row: still(document.doc), doc: null, company: still(document.company) };
}
const quoteRead: Reader = async (_actor, args) => {
  const state = await quoteState(str(args.quoteId));
  return { facts: state?.row ? [{ kind: 'amount', value: formatMoney(state.row.total as string, state.row.currency as string) }] : [], state };
};

/** The email of a document: whose address, what it says in the agent's words, what is attached. */
function mailFacts(mail: { to: string | null; attachment: string | null }, own: { to?: string; subject?: string; body?: string }): ProposalFact[] {
  return [
    mailedTo(own.to || mail.to),
    ...(mail.attachment ? [{ kind: 'attached' as const, value: mail.attachment }] : []),
    ...(own.subject ? [{ kind: 'subject' as const, value: own.subject }] : []),
    ...(own.body ? [{ kind: 'letter' as const, value: own.body }] : []),
  ];
}

const ruleFact = (r: RuleReading): RuleFact => ({
  amount: r.total === null ? null : `${r.total.toFixed(2)} ${r.currency}`, frequency: r.frequency, next: r.nextIssueDate, status: r.status, autoSend: r.autoSend,
});

const linesOf = (args: Args, currency: string, all: boolean): ProposalFact[] => (Array.isArray(args.items) ? [{
  kind: 'lines', all, currency,
  lines: (args.items as { description?: unknown; quantity?: number; unitPrice?: number }[]).map((l) => ({ description: str(l.description), quantity: l.quantity ?? 1, price: Number(l.unitPrice ?? 0) })),
}] : []);

async function recurringRead(actor: Actor, id: string, args: Args | null): Promise<Read> {
  const rule = await findRecurring(actor, id);
  if (!rule) return { facts: [], state: null };
  const state = { ...rule, itemsTemplate: rule.itemsTemplate as RuleState['itemsTemplate'] };
  const now = ruleFact(state);
  const then = args ? await changedRule(state, args) : { ...state, total: null };
  return {
    label: rule.companyName, context: null,
    facts: [
      ...(then.autoSend ? [mailedTo(rule.billingEmail)] : []), { kind: 'rule', now: args ? now : null, then: args ? ruleFact(then as RuleReading) : now },
      ...(args ? linesOf(args, then.currency, true) : []),
    ],
    recipient: rule.billingEmail, state: { row: still(await rowOf(recurringInvoices, id)), to: rule.billingEmail },
  };
}

/** Publications as they stand: their text, media, account and the channel ordi would post them to. */
async function posts(ids: string[]) {
  const { db } = getDb();
  if (!ids.length) return [];
  const [rows, parts, media, titles] = await Promise.all([
    db.select({ item: contentItems, account: contentAccounts, channel: contentChannels }).from(contentItems)
      .innerJoin(contentAccounts, eq(contentAccounts.id, contentItems.accountId)).leftJoin(contentChannels, eq(contentChannels.accountId, contentAccounts.id)).where(inArray(contentItems.id, ids)),
    db.select().from(contentItemParts).where(inArray(contentItemParts.itemId, ids)).orderBy(asc(contentItemParts.itemId), asc(contentItemParts.position)),
    db.select().from(contentItemAssets).where(inArray(contentItemAssets.itemId, ids)).orderBy(asc(contentItemAssets.itemId), asc(contentItemAssets.position), asc(contentItemAssets.assetVersionId)),
    itemLabels(ids),
  ]);
  return ids.flatMap((id) => {
    const row = rows.find((r) => r.item.id === id);
    if (!row) return [];
    const channel = row.channel?.token ? row.channel : null;
    return [{
      item: row.item, title: titles.get(id) || null, texts: parts.filter((p) => p.itemId === id).map((p) => p.body), media: media.filter((m) => m.itemId === id).map((m) => m.assetVersionId),
      account: row.account.handle, archived: !!row.account.archivedAt,
      channel: channel ? { chatId: channel.chatId, name: channel.username ? `@${channel.username}` : channel.title, connectedAt: channel.connectedAt } : null,
    }];
  });
}
type Post = Awaited<ReturnType<typeof posts>>[number];
const postState = (all: Post[]) => all.map((p) => ({ ...p, item: still(p.item) }));

async function publishRead(ids: string[], atOnce: boolean): Promise<Read> {
  const all = await posts(ids);
  const channels = [...new Set(all.flatMap((p) => (p.channel ? [p.channel.name] : [])))].join(', ');
  return {
    facts: [
      ...(channels && all.length === 1 ? [{ kind: 'channel' as const, value: channels }] : []),
      ...all.map((p): ProposalFact => ({
        kind: 'post', title: p.title, link: contentItemPath(p.item.id), channel: p.channel?.name ?? null, alone: all.length === 1, text: p.texts.join('\n\n'), media: p.media.length, at: atOnce ? 'now' : p.item.publishAt?.toISOString() ?? null,
      })),
    ],
    recipient: channels || null, state: postState(all),
  };
}

/** A change to a publication: approved, it needs approving again. */
async function contentRead(id: string, facts: ProposalFact[]): Promise<Read> {
  const all = await posts([id]);
  const status = all[0]?.item.status === 'paused' ? all[0].item.pausedFrom : all[0]?.item.status;
  return { facts: [...facts, ...(status === 'approved' ? [{ kind: 'withdraws_approval' as const }] : [])], state: postState(all) };
}
const partsOf = (args: Args): ProposalFact[] => replaces(Array.isArray(args.parts) ? args.parts.join('\n\n') : undefined);

/** Media of the publication's own brand, by name; any other id is nobody's to be named here. */
async function mediaRead(args: Args): Promise<Read> {
  const { db } = getDb();
  const [version, instead] = [str(args.assetVersionId), str(args.replaces)];
  const rows = await db.select({ id: contentAssetVersions.id, title: contentAssets.title, versionNo: contentAssetVersions.versionNo }).from(contentAssetVersions)
    .innerJoin(contentAssets, eq(contentAssets.id, contentAssetVersions.assetId)).innerJoin(contentItems, eq(contentItems.brandId, contentAssets.brandId))
    .where(and(eq(contentItems.id, str(args.id)), inArray(contentAssetVersions.id, [version, instead])));
  const name = (id: string) => { const row = rows.find((r) => r.id === id); return row ? `${row.title} (v${row.versionNo})` : id; };
  return contentRead(str(args.id), [{ kind: 'media', value: name(version), ...(instead ? { instead: name(instead) } : {}) }]);
}

/** A deletion, or another act on one record that has nothing more to say than its name. */
const record = (table: any, key: string): Reader => async (_actor, args) => ({ facts: [], state: still(await rowOf(table, str(args[key]))) });

/** The longest text of a skill a message holds whole; a longer one, or one with a password in it, is read and approved in ordi. */
const WHOLE_INSTRUCTION = 2000;
async function skillRead(args: Args, id: string | null): Promise<Read> {
  const text = str(args.instruction);
  return {
    facts: [...(id ? renames(args.name) : []), ...(text ? [{ kind: 'instruction' as const, value: text }] : [])],
    state: id ? still(await rowOf(assistantSkills, id)) : null, hidden: text.length > WHOLE_INSTRUCTION || redactPastedSecrets(text) !== text,
  };
}

const READERS: Record<string, Reader> = {
  update_project: async (_actor, args) => {
    const wanted = str(args.project);
    const [row] = await getDb().db.select().from(projects).where(and(isNull(projects.deletedAt), sql`(${projects.id} = ${wanted} or upper(${projects.key}) = upper(${wanted}))`)).limit(1);
    return {
      facts: [...renames(args.name), ...(args.description === undefined ? [] : replaces(args.description ?? '', 'description'))],
      state: still(row),
    };
  },
  delete_workflow_status: async (_actor, args) => {
    const { db } = getDb();
    const wanted = str(args.project);
    const all = await db.select({ id: taskStatuses.id, name: taskStatuses.name, isDefault: taskStatuses.isDefault }).from(taskStatuses).innerJoin(projects, eq(projects.id, taskStatuses.projectId))
      .where(sql`(${projects.id} = ${wanted} or upper(${projects.key}) = upper(${wanted}))`).orderBy(asc(taskStatuses.id));
    const pick = (ref: string) => all.find((s) => s.id === ref) ?? all.find((s) => s.name.toLowerCase() === ref.toLowerCase());
    const [from, to] = [pick(str(args.status)), pick(str(args.moveTasksTo))];
    const [held] = from ? await db.select({ n: sql<number>`count(*)::int` }).from(tasks).where(and(eq(tasks.statusId, from.id), isNull(tasks.deletedAt))) : [];
    return { facts: [{ kind: 'moves_tasks', count: Number(held?.n ?? 0), to: to?.name ?? str(args.moveTasksTo), becomesDefault: !!from?.isDefault }], state: { from, to } };
  },
  remove_project_resource: record(projectResources, 'resourceId'),
  remove_project_budget: async (actor, args) => {
    const wanted = str(args.project);
    const [row] = await getDb().db.select({ budget: projectBudgets }).from(projectBudgets).innerJoin(projects, eq(projects.id, projectBudgets.projectId))
      .where(and(isNull(projects.deletedAt), sql`(${projects.id} = ${wanted} or upper(${projects.key}) = upper(${wanted}))`));
    if (!row) return { facts: [], state: null };
    const { amount, currency, hours, period, hoursPeriod } = row.budget;
    return {
      facts: [{
        kind: 'budget',
        amount: amount === null ? null : { value: actor.access.permissions.has('finance.read') ? formatMoney(amount, currency) : null, monthly: period === 'month' },
        hours: hours === null ? null : { value: Number(hours), monthly: (hoursPeriod ?? period) === 'month' },
      }],
      state: still(row.budget),
    };
  },
  update_task: async (_actor, args) => {
    const ref = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(str(args.taskId));
    const [named] = ref ? await getDb().db.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(sql`upper(${projects.key}) = upper(${ref[1]!}) and ${tasks.number} = ${Number(ref[2])} and ${projects.deletedAt} is null`) : [];
    return taskRead(ref ? named?.id ?? '' : str(args.taskId), args);
  },
  upsert_task: (_actor, args, targetId) => taskRead(targetId ?? '', args),
  update_note: async (_actor, args) => ({ facts: replaces(args.text), state: still(await rowOf(notes, str(args.noteId))) }),
  update_kb_page: async (_actor, args) => ({ facts: [...renames(args.title), ...replaces(args.text)], state: still(await rowOf(kbPages, str(args.pageId))) }),
  renew_client_portal_link: record(companies, 'companyId'),

  send_invoice: async (_actor, args) => {
    const id = str(args.invoiceId);
    const [state, mail] = await Promise.all([invoiceState(id), invoiceSendPreview(id).catch(() => null)]);
    return { facts: [...mailFacts({ to: mail?.to ?? null, attachment: mail?.attachment ?? null }, {}), ...invoiceAmount(state)], recipient: mail?.to, state: { ...state, mail } };
  },
  send_invoice_reminder: async (_actor, args) => {
    const id = str(args.invoiceId);
    const [state, letter] = await Promise.all([invoiceState(id), reminderPreview(id).catch(() => null)]);
    const to = str(args.expectedTo) || letter?.to || null;
    const owed = typeof args.expectedOwed === 'number' ? args.expectedOwed : letter?.owed;
    return {
      // The description names the amount and the address in one line with the invoice.
      label: (state?.row?.number as string | undefined) ?? undefined,
      facts: [
        ...mailFacts({ to, attachment: null }, { subject: str(args.subject) || letter?.subject, body: str(args.body) || letter?.body }),
        ...(owed === undefined ? [] : [{ kind: 'amount' as const, value: formatMoney(owed, (state?.row?.currency as string | undefined) ?? null) }]),
      ],
      recipient: to, state: { ...state, letter: letter && { rev: letter.rev, to: letter.to, blocked: letter.blocked } },
    };
  },
  send_quote: async (_actor, args) => {
    const id = str(args.quoteId);
    const [state, mail, [company]] = await Promise.all([
      quoteState(id), quoteSendPreview(id).catch(() => null),
      getDb().db.select({ name: companies.name }).from(quotes).innerJoin(companies, eq(companies.id, quotes.companyId)).where(eq(quotes.id, id)),
    ]);
    const to = str(args.to) || mail?.to || null;
    return {
      context: company?.name ?? null,
      facts: [
        ...mailFacts({ to, attachment: mail?.attachment ?? null }, { subject: str(args.subject), body: str(args.message) }),
        ...(state?.row ? [{ kind: 'amount' as const, value: formatMoney(state.row.total as string, state.row.currency as string) }] : []),
      ],
      recipient: to, state: { ...state, mail },
    };
  },
  mark_invoice_sent: (_actor, args) => invoiceRead(str(args.invoiceId)),
  cancel_invoice: (_actor, args) => invoiceRead(str(args.invoiceId)),
  delete_invoice: (_actor, args) => invoiceRead(str(args.invoiceId)),
  create_credit_note: async (_actor, args) => {
    const inv = await rowOf(invoices, str(args.invoiceId));
    return invoiceRead(str(args.invoiceId), [{ kind: 'amount', value: formatMoney(Number(args.amount), inv?.currency ?? null) }, { kind: 'reason', value: str(args.reason) }]);
  },
  delete_credit_note: record(creditNotes, 'creditNoteId'),
  delete_payment: record(payments, 'paymentId'),
  mark_quote_sent: quoteRead,
  mark_quote_accepted: quoteRead,
  convert_quote_to_invoice: quoteRead,
  delete_quote: quoteRead,
  // A salary's name and amount are never said in a messenger.
  delete_expense: async (_actor, args) => {
    const row = await rowOf(expenses, str(args.expenseId));
    return { facts: [], state: still(row), hidden: !!row && await isPayroll('expense', row.id) };
  },
  apply_rate_to_unbilled_time: async (_actor, args) => {
    const wanted = str(args.project);
    const { db } = getDb();
    const [p] = await db.select({ id: projects.id }).from(projects).where(sql`(${projects.id} = ${wanted} or upper(${projects.key}) = upper(${wanted})) and ${projects.deletedAt} is null`).limit(1);
    if (!p) return { facts: [], state: null };
    const { hours, pricedHours, rates: applied } = await unratedHours(p.id);
    const rates = await db.select().from(projectRates).where(eq(projectRates.projectId, p.id)).orderBy(asc(projectRates.id));
    return {
      facts: [{ kind: 'hours', value: pricedHours, left: Math.round((hours - pricedHours) * 100) / 100, rates: applied.map((r) => ({ rate: r.hourlyRate, currency: r.currency })).sort((x, y) => x.currency.localeCompare(y.currency) || x.rate - y.rate) }],
      state: rates,
    };
  },
  create_recurring_invoice: async (_actor, args) => {
    const company = await rowOf(companies, str(args.companyId));
    const then = ruleFact(await changedRule({ currency: '', frequency: '', nextIssueDate: '', status: 'active', autoSend: false, itemsTemplate: [] }, args));
    return {
      context: null, facts: [mailedTo(company?.billingEmail), { kind: 'rule', now: null, then }, ...linesOf(args, str(args.currency), false)],
      recipient: company?.billingEmail ?? null, state: still(company), unset: { endDate: null },
    };
  },
  update_recurring_invoice: (actor, args) => recurringRead(actor, str(args.recurringInvoiceId), args),
  delete_recurring_invoice: (actor, args) => recurringRead(actor, str(args.recurringInvoiceId), null),
  set_reminder_rule: async (_actor, args) => {
    const row = await rowOf(reminderRules, str(args.ruleId));
    const then = typeof args.days === 'number' ? args.days : Number(row?.offsetDays ?? 0);
    return { label: '', context: null, facts: [{ kind: 'days', now: row?.offsetDays ?? null, then, active: typeof args.active === 'boolean' ? args.active : row?.active ?? true }], state: still(row) };
  },
  delete_reminder_rule: async (_actor, args) => {
    const row = await rowOf(reminderRules, str(args.ruleId));
    return { label: '', context: null, facts: row ? [{ kind: 'days', now: null, then: row.offsetDays, active: row.active }] : [], state: still(row) };
  },

  create_skill: (_actor, args) => skillRead(args, null),
  update_skill: (_actor, args) => skillRead(args, str(args.skillId)),
  delete_skill: record(assistantSkills, 'skillId'),
  // Its instruction, when it runs and as whom are decided on together, and a message holds no more than a part: in ordi.
  create_automation: async () => ({ facts: [], state: null, hidden: true }),
  update_automation: async () => ({ facts: [], state: null, hidden: true }),
  // Pinned to what it said when it was proposed (`rev`): a run since is no news.
  delete_automation: async () => ({ facts: [], state: null }),

  delete_brand: record(contentBrands, 'brand'),
  delete_content: (_actor, args) => contentRead(str(args.id), []),
  delete_idea: record(contentIdeas, 'id'),
  delete_asset: record(contentAssets, 'id'),
  update_content: async (_actor, args) => contentRead(str(args.id), partsOf(args)),
  upsert_content: async (_actor, args, targetId) => contentRead(targetId ?? '', partsOf(args)),
  attach_asset_to_content: (_actor, args) => mediaRead(args),
  detach_asset_from_content: (_actor, args) => mediaRead(args),
  publish_content_now: (_actor, args) => publishRead([str(args.id)], true),
  pause_content: (_actor, args) => publishRead([str(args.id)], false),
  // The description checked the first one only.
  approve_content: async (actor, args) => {
    const ids = (Array.isArray(args.items) ? args.items as { id?: unknown }[] : []).map((i) => str(i.id));
    const open = await Promise.all(ids.map((id) => userCanSeeContentItem(actor.userId, id)));
    return open.every(Boolean) ? publishRead(ids, false) : { facts: [], state: null, hidden: true };
  },

  // As accepting it would run it: the values this call changes are in the preview, not beside an older one.
  accept_suggestion: async (actor, args) => {
    const s = await suggestionIfAccepted(actor, str(args.suggestionId), str(args.action), args.edits as Record<string, string | null> | undefined).catch(() => null);
    if (!s) return { facts: [], state: null, hidden: true };
    const { action } = s;
    const preview = action.preview?.kind === 'text' ? action.preview.text
      : action.preview?.lines.map((l) => [l.label, l.detail, l.value].filter(Boolean).join(', ')).join('\n') ?? '';
    const beside = action.fields.filter((f) => (f.value ? !preview.includes(f.value) : f.edited)).map((f) => ({ field: f.key, label: f.label, value: f.value }));
    return {
      context: action.label, tool: action.tool ?? undefined, outgoing: !!action.tool && leavesTheCompany(action.tool),
      facts: [...(preview ? [{ kind: 'preview' as const, value: preview }] : []), ...(beside.length ? [{ kind: 'sets' as const, fields: beside }] : [])],
      // An email's first line names its address.
      recipient: /[^\s:<>]+@[^\s:<>]+/.exec(preview.split('\n')[0]!)?.[0] ?? null,
      state: s,
    };
  },
};

/**
 * The arguments a tool's reader says itself, and those that say nothing to a
 * person: ids of what the message names, versions, switches of the call.
 * Every other argument is listed as it is, so one nobody thought of, or added
 * later, is in the message instead of missing from it.
 */
const TOLD: Record<string, string[]> = {
  update_project: ['project', 'name', 'description', 'expectedVersion'],
  delete_workflow_status: ['project', 'status', 'moveTasksTo'],
  remove_project_resource: ['resourceId'], remove_project_budget: ['project', 'rev'],
  update_task: ['taskId', 'title', 'text', 'expectedVersion'],
  upsert_task: ['project', 'key', 'title', 'text', 'keyField', 'ifExists', 'force'],
  update_note: ['noteId', 'text'],
  update_kb_page: ['pageId', 'title', 'text'],
  renew_client_portal_link: ['companyId'],
  send_invoice: ['invoiceId'], mark_invoice_sent: ['invoiceId'], cancel_invoice: ['invoiceId'], delete_invoice: ['invoiceId'],
  send_invoice_reminder: ['invoiceId', 'rev', 'expectedTo', 'expectedOwed', 'subject', 'body'],
  send_quote: ['quoteId', 'to', 'subject', 'message'],
  mark_quote_sent: ['quoteId'], mark_quote_accepted: ['quoteId'], convert_quote_to_invoice: ['quoteId'], delete_quote: ['quoteId'],
  create_credit_note: ['invoiceId', 'amount', 'reason'],
  delete_credit_note: ['creditNoteId'], delete_payment: ['paymentId'], delete_expense: ['expenseId'],
  apply_rate_to_unbilled_time: ['project'],
  create_recurring_invoice: ['companyId', 'items', 'frequency', 'nextIssueDate', 'autoSend'],
  update_recurring_invoice: ['recurringInvoiceId', 'version', 'items', 'frequency', 'nextIssueDate', 'status', 'autoSend'],
  delete_recurring_invoice: ['recurringInvoiceId'],
  set_reminder_rule: ['ruleId', 'days', 'active', 'expectedUpdatedAt'], delete_reminder_rule: ['ruleId'],
  create_skill: ['name', 'instruction'], update_skill: ['skillId', 'name', 'instruction', 'version'], delete_skill: ['skillId', 'version'],
  create_automation: [], update_automation: [], delete_automation: ['automationId', 'rev'],
  delete_brand: ['brand'], delete_content: ['id', 'version'], delete_idea: ['id', 'version'], delete_asset: ['id', 'version'],
  update_content: ['id', 'version', 'parts'],
  upsert_content: ['brand', 'key', 'parts', 'force', 'version'],
  attach_asset_to_content: ['id', 'version', 'asset', 'assetVersionId', 'replaces'], detach_asset_from_content: ['id', 'version', 'assetVersionId'],
  publish_content_now: ['id', 'snapshotHash'], approve_content: ['items'], pause_content: ['id', 'version', 'resume'],
  accept_suggestion: ['suggestionId', 'action', 'rev', 'edits'],
};

/** Tools with a reader: every one that waits for approval has one (tested). */
export const DETAILED_TOOLS = Object.keys(READERS);

/** For the one person who decides it: they read what nobody else may, such as a new skill's text. */
export async function proposalDetails(actor: Actor, proposal: { tool: string; arguments: unknown; targetId: string | null }): Promise<ProposalDetails> {
  const args = (proposal.arguments ?? {}) as Args;
  const described = await describeProposal(actor, proposal.tool, args, undefined, proposal.targetId, true);
  const base = { title: described.title, label: described.target.label, context: described.target.context, link: described.target.link, tool: proposal.tool };
  const reader = READERS[proposal.tool];
  // The facts are read past the access checks of the description, so only for a record it may name.
  const unseen = { ...base, label: null, facts: [], outgoing: leavesTheCompany(proposal.tool), recipient: null, fingerprint: '' };
  if (!described.visible || !reader) return unseen;
  const read = await reader(actor, args, proposal.targetId);
  if (read.hidden) return unseen;
  const shown = {
    ...base, label: read.label ?? base.label, context: read.context === undefined ? base.context : read.context, tool: read.tool ?? proposal.tool,
    facts: [...read.facts, ...await sets({ ...read.unset, ...args }, TOLD[proposal.tool] ?? [])], outgoing: read.outgoing ?? leavesTheCompany(proposal.tool), recipient: read.recipient ?? null,
  };
  return { ...shown, fingerprint: sha256(JSON.stringify([proposal.tool, args, shown, read.state])) };
}

/**
 * What a call the person starts themselves would reach, as the same call
 * proposed by an agent is read: whether it leaves the company, to whom, and
 * everything it rests on as one hash. Null when that cannot be told from here.
 */
export async function callReach(actor: Actor, tool: string, args: Args): Promise<{ outgoing: boolean; recipient: string | null; fingerprint: string } | null> {
  const reader = READERS[tool];
  const outgoing = leavesTheCompany(tool);
  if (!reader) return outgoing ? null : { outgoing, recipient: null, fingerprint: sha256(JSON.stringify([tool, args])) };
  const read = await reader(actor, args, null);
  if (read.hidden) return null;
  return { outgoing: read.outgoing ?? outgoing, recipient: read.recipient ?? null, fingerprint: sha256(JSON.stringify([tool, args, read.facts, read.state])) };
}
